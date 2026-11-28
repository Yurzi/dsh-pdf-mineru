/**
 * self-hosted-v1.ts — MinerU 4.1+ self-hosted Tasks API adapter.
 *
 * Wire contract (see https://opendatalab.github.io/MinerU/usage/tasks/):
 *   GET  /v1/health                   confirm Tasks capabilities
 *   GET  /v1/tiers                    list advertised parse tiers
 *   POST /v1/tasks                    submit a JSON file manifest (202, task_id)
 *   PUT  files[].upload.url           stream raw bytes when a file is waiting-file
 *   GET  /v1/tasks/{task_id}          poll task and per-file status
 *   GET  files[].result_url           download the per-file default ZIP
 *
 * A task requests `output_formats: ["default"]`, which returns a ZIP containing
 * `markdown.md`, `middle_json.json`, `structured_content.json` and `images/*`.
 * MinerU 4.1 removed `model_output.json` from API results, so this provider does
 * not require the `model-output` artifact.
 *
 * HTTP and per-file errors use `{ "error": { code, message, param? } }` (`type` is
 * no longer emitted). Diagnostics lead with that code and keep it as `providerCode`.
 *
 * The MinerU 4.0.x Jobs API (`/v1/uploads`, `/v1/parse/jobs`) is not supported.
 */

import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import { putSourceBytes, resolveTransferUrl, transferHeaders } from './upload.js'
import { canonicalizingSink } from './canonical-artifacts.js'
import type { MinerUFileState, MinerUJobState } from '../../domain/job.js'
import type { MinerUFileId } from '../../domain/ids.js'
import { SELF_HOSTED_TIERS, type SelfHostedV1Config } from '../../config/model.js'
import type { CanonicalParseRequest, PreparedSourceFile } from '../../domain/request.js'
import {
  MinerUError,
  type MinerUFailure,
  failure,
  sanitizeDiagnostic,
  toMinerUFailure,
} from '../../domain/errors.js'
import { assertSourcesUnchanged } from '../../source/prepared-source.js'
import {
  ProviderHttpClient,
  describeV1Error,
  extractErrorDetail,
  safeProviderCode,
} from '../http/http-client.js'
import { extractSafeZip } from '../http/safe-zip.js'
import {
  type MinerUProvider,
  type ProviderCapabilities,
  type ProviderCallContext,
  type ProviderCollectedFile,
  type ProviderCollection,
  type ProviderFileSnapshot,
  type ProviderJobRef,
  type ProviderJobSnapshot,
  type ProviderProbeResult,
  type ProviderSubmission,
  type ProviderSubmittedFile,
} from '../contract.js'
import {
  type ArtifactSink,
} from '../../storage/artifact-port.js'
import {
  type ProviderRetryOperation,
  executeWithRetry,
  isRetryableHttpStatus,
  parseRetryAfter,
  readBoundedResponseText,
} from '../http/retry.js'

/** The Tasks output format that carries the canonical Markdown, JSON and image artifacts. */
export const SELF_HOSTED_V1_ARCHIVE_FORMAT = 'default'

/** Statuses that may mean an expired or rotated result download URL; collect re-queries once. */
const REFRESHABLE_DOWNLOAD_STATUSES = new Set([401, 403, 404, 410])

export interface SelfHostedV1HealthResponse {
  readonly status?: string
  readonly version?: string
  readonly features?: {
    readonly task_output_formats?: readonly string[]
    readonly output_formats?: readonly string[]
    readonly sources?: readonly string[]
  }
}

export interface SelfHostedV1UploadAction {
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly expires_at?: number
}

export interface SelfHostedV1TaskFile {
  readonly file_id?: string | null
  readonly file_name?: string
  readonly name?: string
  readonly page_range?: string
  readonly status?: string
  readonly bytes?: number
  readonly upload?: SelfHostedV1UploadAction | null
  readonly result_url?: string | null
  readonly error?: {
    readonly type?: string | null
    readonly code?: string | null
    readonly message?: string | null
    readonly param?: string | null
  } | null
}

export interface SelfHostedV1TaskResponse {
  readonly task_id?: string
  readonly status?: string
  readonly files?: readonly SelfHostedV1TaskFile[]
  readonly output_formats?: readonly string[]
  readonly progress?: { readonly completed?: number; readonly failed?: number; readonly total?: number } | null
  readonly error?: SelfHostedV1TaskFile['error']
}

interface SelfHostedV1AdapterOptions {
  readonly client: ProviderHttpClient
  readonly baseUrl: URL
}

/** Upper bound for reading the error body of a failed result download. */
const DOWNLOAD_ERROR_BODY_BYTES = 2048

function remoteFileFailure(taskFile: SelfHostedV1TaskFile, fileId: MinerUFileId, credential: string | undefined): MinerUFailure {
  const secrets = [credential ?? '']
  const detail = describeV1Error(taskFile.error, 'Remote document extraction failed')
  const providerCode = safeProviderCode(detail?.code, secrets)
  return failure(
    'REMOTE_PARSE_FAILED',
    sanitizeDiagnostic(detail?.message ?? 'Remote document extraction failed', secrets),
    false,
    { provider: 'self-hosted-v1', fileId, ...(providerCode === undefined ? {} : { providerCode }) },
  )
}

function archiveInvalid(message: string, fileId?: MinerUFileId): MinerUError {
  return new MinerUError(failure('REMOTE_PARSE_FAILED', message, false, {
    provider: 'self-hosted-v1',
    ...(fileId === undefined ? {} : { fileId }),
  }))
}

/**
 * Maps a MinerU Tasks parent status to the plugin's aggregate job state.
 * `canceled` has no dedicated plugin state and is reported as a failed job.
 */
export function mapSelfHostedV1JobState(rawStatus: unknown): MinerUJobState {
  if (typeof rawStatus !== 'string') {
    throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'Missing task status from MinerU server response', false, { provider: 'self-hosted-v1' }))
  }
  switch (rawStatus.toLowerCase()) {
    case 'waiting-file':
    case 'queued':
    case 'pending':
      return 'queued'
    case 'running':
    case 'processing':
      return 'processing'
    case 'completed':
      return 'completed'
    case 'partial':
      return 'partially-completed'
    case 'failed':
    case 'canceled':
    case 'cancelled':
      return 'failed'
    default:
      throw new MinerUError(failure('REMOTE_PARSE_FAILED', `Unknown remote task status: "${rawStatus}"`, false, { provider: 'self-hosted-v1' }))
  }
}

/** Best-effort task state used where an unrecognized status must not fail the whole snapshot. */
function optionalSelfHostedV1JobState(rawStatus: unknown): MinerUJobState | undefined {
  try {
    return mapSelfHostedV1JobState(rawStatus)
  } catch {
    return undefined
  }
}

/** Maps a MinerU Tasks per-file status to the plugin's file state. */
export function mapSelfHostedV1FileState(rawStatus: unknown): MinerUFileState {
  if (typeof rawStatus !== 'string') {
    throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'Missing file status from MinerU server response', false, { provider: 'self-hosted-v1' }))
  }
  switch (rawStatus.toLowerCase()) {
    case 'waiting-file':
    case 'queued':
    case 'pending':
      return 'queued'
    case 'running':
    case 'processing':
      return 'processing'
    case 'completed':
      return 'completed'
    case 'failed':
    case 'canceled':
    case 'cancelled':
      return 'failed'
    default:
      throw new MinerUError(failure('REMOTE_PARSE_FAILED', `Unknown remote file status: "${rawStatus}"`, false, { provider: 'self-hosted-v1' }))
  }
}

function taskFileName(file: SelfHostedV1TaskFile): string | undefined {
  if (typeof file.file_name === 'string') return file.file_name
  if (typeof file.name === 'string') return file.name
  return undefined
}

/**
 * Matches a submitted file to its upstream task entry. A unique upstream `file_id`
 * recorded as `dataId` wins; otherwise the positional entry is used when its name
 * agrees, then a unique name match.
 */
export function matchV1JobFile(
  taskFiles: readonly SelfHostedV1TaskFile[],
  file: ProviderSubmittedFile,
  index: number,
): SelfHostedV1TaskFile | undefined {
  const byId = taskFiles.filter(candidate => candidate.file_id === file.dataId)
  if (byId.length === 1) return byId[0]
  const positional = taskFiles[index]
  const positionalName = positional === undefined ? undefined : taskFileName(positional)
  if (positional !== undefined && (positionalName === undefined || positionalName === file.name)) {
    return positional
  }
  const named = taskFiles.filter(candidate => taskFileName(candidate) === file.name)
  return named.length === 1 ? named[0] : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function looksLikeLegacyJobsHealth(health: SelfHostedV1HealthResponse): boolean {
  const features = health.features
  const formats = features?.output_formats
  const sources = features?.sources
  return (Array.isArray(formats) && formats.includes('zip'))
    || (Array.isArray(sources) && sources.includes('file_id'))
}

/**
 * Positive shape check for a MinerU 4.x health document. The schema always carries a
 * `version` and never the legacy `protocol_version`/queue counters, so a generic proxy or an
 * earlier self-hosted server answering 200 with some other JSON object is not mistaken for it.
 * 4.0.x and 4.1+ share this outer shape; capability checks distinguish the Tasks dialect.
 */
export function isSelfHostedV1Health(value: unknown): value is SelfHostedV1HealthResponse {
  const health = asRecord(value)
  if (health === undefined) return false
  if (typeof health.version !== 'string' || health.version.trim() === '') return false
  if (health.protocol_version !== undefined || health.queued_tasks !== undefined) return false
  const status = health.status
  return status === undefined || status === 'ok' || status === 'healthy' || status === 'unhealthy'
}

export class SelfHostedV1Provider implements MinerUProvider {
  readonly id = 'self-hosted-v1' as const
  readonly config: SelfHostedV1Config
  readonly capabilities: ProviderCapabilities = {
    models: ['pipeline'], parseMethods: ['auto', 'txt', 'ocr'], supportsOcr: true,
    supportsLanguage: false, supportsFormula: false, supportsTable: false,
    supportsPageRanges: true, supportedArtifacts: ['markdown', 'layout', 'content-list', 'images'],
    maxFilesPerSubmission: 10,
  }
  private readonly options: SelfHostedV1AdapterOptions

  constructor(config: SelfHostedV1Config) {
    this.config = config
    const baseUrl = new URL(config.baseURL)
    this.options = { baseUrl,
      client: new ProviderHttpClient({ baseURL: baseUrl, provider: this.id }) }
  }

  compatibilityKey(_request: CanonicalParseRequest): string {
    const { origin, pathname } = this.options.baseUrl
    const hash = createHash('sha256').update(JSON.stringify({
      originAndPath: origin + pathname.replace(/\/+$/, ''),
      configuredVersion: this.config.configuredVersion ?? 'v1',
      tier: this.config.tier ?? null,
    }), 'utf8').digest('hex').slice(0, 24)
    return 'self-hosted-v1:' + hash
  }

  async probe(context: ProviderCallContext): Promise<ProviderProbeResult> {
    try {
      return await this.probeHealth(context, await this.health(context))
    } catch (error) {
      if (context.signal.aborted) throw new MinerUError(failure('CANCELLED', 'Probe operation was cancelled', true))
      const reason = toMinerUFailure(error)
      return { available: false, provider: this.id, protocolVersion: 'v1',
        authentication: reason.code === 'AUTHENTICATION_FAILED' ? 'invalid' : context.credential ? 'unknown' : 'not-configured',
        diagnostics: sanitizeDiagnostic(reason.message, [context.credential ?? '']) }
    }
  }

  /** Cheap protocol probe: answers whether the configured endpoint speaks the 4.1+ Tasks API. */
  async health(context: ProviderCallContext): Promise<SelfHostedV1HealthResponse> {
    let health: unknown
    try {
      health = await this.requestJson<unknown>(
        'GET',
        '/v1/health',
        undefined,
        {},
        context,
        [200],
        { operation: 'probe', retry: true },
      )
    } catch (error: unknown) {
      if (error instanceof MinerUError && error.failure.code === 'JOB_NOT_FOUND') {
        throw new MinerUError(failure(
          'REMOTE_PARSE_FAILED',
          'Endpoint did not answer the MinerU 4.1+ Tasks health document',
          false,
          { provider: 'self-hosted-v1' },
        ))
      }
      throw error
    }
    if (!isSelfHostedV1Health(health)) {
      throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'Endpoint did not answer the MinerU 4.1+ Tasks health document', false, { provider: 'self-hosted-v1' }))
    }
    return health
  }

  private async discoverDeployment(context: ProviderCallContext, health: SelfHostedV1HealthResponse) {
    const response = await this.requestJson<{ readonly data?: readonly { readonly id?: unknown }[] }>(
      'GET', '/v1/tiers', undefined, {}, context, [200], { operation: 'probe', retry: true },
    )
    if (!Array.isArray(response?.data)) throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'Invalid V1 tiers response', false, { provider: this.id }))
    const availableTiers = [...new Set(response.data.map(item => item?.id).filter((id): id is string => typeof id === 'string' && (SELF_HOSTED_TIERS as readonly string[]).includes(id)))]
    const outputFormats = Array.isArray(health.features?.task_output_formats)
      ? [...new Set(health.features.task_output_formats.filter(value => ['default', 'docx', 'html', 'latex'].includes(value)))] : []
    const sourceTypes = Array.isArray(health.features?.sources)
      ? [...new Set(health.features.sources.filter(value => ['upload', 'url'].includes(value)))] : []
    return { availableTiers, outputFormats, sourceTypes }
  }

  private deploymentIssue(
    health: SelfHostedV1HealthResponse,
    deployment: { availableTiers: readonly string[]; outputFormats: readonly string[]; sourceTypes: readonly string[] },
  ): string | undefined {
    if (looksLikeLegacyJobsHealth(health) && (!deployment.outputFormats.includes('default') || !deployment.sourceTypes.includes('upload'))) {
      return 'This server speaks the MinerU 4.0.x Jobs API, which is no longer supported. Upgrade the deployment to MinerU 4.1 or later (Tasks API).'
    }
    if (!deployment.outputFormats.includes('default')) return 'This V1 deployment does not advertise the required default task output'
    if (!deployment.sourceTypes.includes('upload')) return 'This V1 deployment does not advertise upload sources'
    if (deployment.availableTiers.length === 0) return 'This V1 deployment advertises no supported parse tiers'
    if (this.config.tier !== undefined && !deployment.availableTiers.includes(this.config.tier)) return 'The configured V1 tier is not available on this deployment'
    return undefined
  }

  private async probeHealth(context: ProviderCallContext, health: SelfHostedV1HealthResponse): Promise<ProviderProbeResult> {
    const deployment = await this.discoverDeployment(context, health)
    const healthy = health.status === undefined || health.status === 'ok' || health.status === 'healthy'
    const diagnostics = healthy ? this.deploymentIssue(health, deployment) : 'Server reported unhealthy status'
    return {
      available: healthy && diagnostics === undefined, provider: this.id, protocolVersion: 'v1',
      authentication: context.credential?.trim() ? 'valid' : 'not-configured',
      ...(typeof health.version === 'string' ? { serverVersion: health.version } : {}),
      ...deployment, ...(diagnostics === undefined ? {} : { diagnostics }),
    }
  }

  private requireTasksDeployment(health: SelfHostedV1HealthResponse, deployment: Awaited<ReturnType<SelfHostedV1Provider['discoverDeployment']>>): void {
    if (health.status !== undefined && health.status !== 'ok' && health.status !== 'healthy') {
      throw new MinerUError(failure('PROVIDER_UNAVAILABLE', 'V1 server reported unhealthy status', true, { provider: this.id }))
    }
    const issue = this.deploymentIssue(health, deployment)
    if (issue !== undefined) throw new MinerUError(failure('UNSUPPORTED_OPTION', issue, false, { provider: this.id }))
  }

  async submit(
    request: CanonicalParseRequest,
    sources: readonly PreparedSourceFile[],
    context: ProviderCallContext,
  ): Promise<ProviderSubmission> {
    context.signal.throwIfAborted()
    if (sources.length !== request.files.length) {
      throw new MinerUError(failure('INVALID_REQUEST', 'Prepared source files count does not match request files count'))
    }
    await assertSourcesUnchanged(sources, context.signal)
    const health = await this.health(context)
    this.requireTasksDeployment(health, await this.discoverDeployment(context, health))

    const pageRange = request.semantics.pages?.trim()
    const tier = this.config.tier
    const payload = {
      files: sources.map(source => ({
        file_name: source.name,
        bytes: source.bytes,
        sha256sum: source.sha256,
        ...(pageRange === undefined || pageRange === '' ? {} : { page_range: pageRange }),
      })),
      ...(tier === undefined ? {} : { tier }),
      ocr_mode: request.semantics.parseMethod,
      output_formats: [SELF_HOSTED_V1_ARCHIVE_FORMAT],
    }

    const created = await this.requestJson<SelfHostedV1TaskResponse>(
      'POST',
      '/v1/tasks',
      JSON.stringify(payload),
      { 'content-type': 'application/json' },
      context,
      [202],
      { operation: 'submit', retry: false },
    )
    const taskId = created?.task_id
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'MinerU server did not return a valid task_id', false, { provider: 'self-hosted-v1' }))
    }

    const createdFiles = Array.isArray(created.files) ? created.files : []
    const submittedFiles: ProviderSubmittedFile[] = []
    let uploaded = false
    for (let index = 0; index < sources.length; index++) {
      context.signal.throwIfAborted()
      const source = sources[index]!
      const createdFile = createdFiles[index]
      const upstreamId = createdFile?.file_id
      if (typeof upstreamId !== 'string' || upstreamId.trim() === '') {
        throw new MinerUError(failure('REMOTE_PARSE_FAILED', `MinerU server did not return a file id for "${source.name}"`, false, { provider: 'self-hosted-v1', fileId: source.fileId }))
      }
      submittedFiles.push({ dataId: upstreamId, fileId: source.fileId, name: source.name })
      if (createdFile?.status === 'waiting-file' && createdFile.upload && typeof createdFile.upload.url === 'string' && createdFile.upload.url.trim() !== '') {
        await putSourceBytes(createdFile.upload.url, createdFile.upload.headers, source, context, this.options.baseUrl)
        uploaded = true
      }
    }

    const ref: ProviderJobRef = { provider: 'self-hosted-v1', taskId, files: submittedFiles }
    const snapshot = this.snapshotFromTask(ref, uploaded ? await this.getTask(taskId, context, 'inspect') : created, context)
    return { ref, state: snapshot.state, files: snapshot.files }
  }

  async inspect(ref: ProviderJobRef, context: ProviderCallContext): Promise<ProviderJobSnapshot> {
    context.signal.throwIfAborted()
    if (ref.provider !== 'self-hosted-v1') {
      throw new MinerUError(failure('INVALID_REQUEST', `Unsupported provider ref for the self-hosted V1 API adapter`))
    }
    return this.snapshotFromTask(ref, await this.getTask(ref.taskId, context, 'inspect'), context)
  }

  async collect(
    ref: ProviderJobRef,
    request: CanonicalParseRequest,
    sink: ArtifactSink,
    context: ProviderCallContext,
  ): Promise<ProviderCollection> {
    context.signal.throwIfAborted()
    if (ref.provider !== 'self-hosted-v1') {
      throw new MinerUError(failure('INVALID_REQUEST', `Unsupported provider ref for the self-hosted V1 API adapter`))
    }

    let task = await this.getTask(ref.taskId, context, 'collect')
    const collectedFiles: ProviderCollectedFile[] = []

    for (let index = 0; index < ref.files.length; index++) {
      context.signal.throwIfAborted()
      const file = ref.files[index]!
      let taskFile = matchV1JobFile(Array.isArray(task.files) ? task.files : [], file, index)
      if (taskFile === undefined) {
        throw new MinerUError(failure('RESULT_NOT_READY', `Result for file "${file.name}" is not ready`, true, {
          provider: 'self-hosted-v1',
          fileId: file.fileId,
        }))
      }

      const fileState = mapSelfHostedV1FileState(taskFile.status)
      if (fileState === 'failed') {
        collectedFiles.push({
          fileId: file.fileId,
          name: file.name,
          artifacts: [],
          failure: remoteFileFailure(taskFile, file.fileId, context.credential),
        })
        continue
      }
      if (fileState !== 'completed') {
        throw new MinerUError(failure('RESULT_NOT_READY', `Result for file "${file.name}" is not ready (state: ${String(taskFile.status)})`, true, {
          provider: 'self-hosted-v1',
          fileId: file.fileId,
        }))
      }

      let resultUrl = taskFile.result_url
      if (typeof resultUrl !== 'string' || resultUrl.trim() === '') {
        throw archiveInvalid(`Completed file "${file.name}" has no result URL`, file.fileId)
      }

      let temporary: { path: string }
      try {
        temporary = await this.downloadResultArchive(resultUrl, sink, context, index)
      } catch (error) {
        if (!isRefreshableDownloadError(error)) throw error
        task = await this.getTask(ref.taskId, context, 'collect')
        taskFile = matchV1JobFile(Array.isArray(task.files) ? task.files : [], file, index)
        resultUrl = taskFile?.result_url
        if (typeof resultUrl !== 'string' || resultUrl.trim() === '') {
          throw archiveInvalid(`Completed file "${file.name}" has no result URL after refresh`, file.fileId)
        }
        temporary = await this.downloadResultArchive(resultUrl, sink, context, index)
      }

      const extracted = await extractSafeZip({
        zipPath: temporary.path,
        sink: canonicalizingSink(sink),
        files: [{ fileId: file.fileId, dataId: file.dataId, name: file.name }],
        requiredArtifacts: request.requiredArtifacts,
        limits: context.limits,
        signal: context.signal,
      })
      collectedFiles.push(...extracted)
    }

    return { files: collectedFiles }
  }

  private async getTask(
    taskId: string,
    context: ProviderCallContext,
    operation: ProviderRetryOperation,
  ): Promise<SelfHostedV1TaskResponse> {
    return await this.requestJson<SelfHostedV1TaskResponse>(
      'GET',
      `/v1/tasks/${encodeURIComponent(taskId)}`,
      undefined,
      {},
      context,
      [200],
      { operation, retry: true },
    )
  }

  private snapshotFromTask(
    ref: Extract<ProviderJobRef, { readonly provider: 'self-hosted-v1' }>,
    task: SelfHostedV1TaskResponse,
    context: ProviderCallContext,
  ): { state: MinerUJobState; files: readonly ProviderFileSnapshot[] } {
    const taskFiles = Array.isArray(task?.files) ? task.files : []

    if (taskFiles.length === 0) {
      const state = mapSelfHostedV1JobState(task?.status)
      const fileState: MinerUFileState = state === 'queued' || state === 'processing' ? state : 'failed'
      return {
        state,
        files: ref.files.map(file => ({
          fileId: file.fileId,
          state: fileState,
          rawState: typeof task?.status === 'string' ? task.status : undefined,
          ...(fileState === 'failed'
            ? { failure: failure('REMOTE_PARSE_FAILED', 'Remote parse task did not complete', false, { provider: 'self-hosted-v1', fileId: file.fileId }) }
            : {}),
        })),
      }
    }

    const snapshots: ProviderFileSnapshot[] = []
    let hasNonTerminal = false
    let everyQueued = true
    let allCompleted = true
    let allFailed = true
    const terminalTask = optionalSelfHostedV1JobState(task?.status)
    const taskFinished = terminalTask === 'completed' || terminalTask === 'failed' || terminalTask === 'partially-completed'

    for (let index = 0; index < ref.files.length; index++) {
      const file = ref.files[index]!
      const taskFile = matchV1JobFile(taskFiles, file, index)
      if (taskFile === undefined) {
        const missingState: MinerUFileState = taskFinished ? 'failed' : 'processing'
        snapshots.push({
          fileId: file.fileId,
          state: missingState,
          rawState: 'pending',
          ...(missingState === 'failed'
            ? { failure: failure('REMOTE_PARSE_FAILED', 'Remote parse task finished without a result for this file', false, { provider: 'self-hosted-v1', fileId: file.fileId }) }
            : {}),
        })
        if (missingState === 'processing') hasNonTerminal = true
        everyQueued = false
        allCompleted = false
        if (missingState !== 'failed') allFailed = false
        continue
      }

      const fileState = mapSelfHostedV1FileState(taskFile.status)
      snapshots.push({
        fileId: file.fileId,
        state: fileState,
        rawState: typeof taskFile.status === 'string' ? taskFile.status : undefined,
        ...(fileState === 'failed' ? { failure: remoteFileFailure(taskFile, file.fileId, context.credential) } : {}),
      })

      if (fileState !== 'completed' && fileState !== 'failed') hasNonTerminal = true
      if (fileState !== 'queued') everyQueued = false
      if (fileState !== 'completed') allCompleted = false
      if (fileState !== 'failed') allFailed = false
    }

    let state: MinerUJobState
    if (hasNonTerminal) state = everyQueued ? 'queued' : 'processing'
    else if (allCompleted) state = 'completed'
    else if (allFailed) state = 'failed'
    else state = 'partially-completed'

    return { state, files: snapshots }
  }

  /** Downloads a completed file's result archive into a bounded staging temporary file. */
  private async downloadResultArchive(
    rawResultUrl: string,
    sink: ArtifactSink,
    context: ProviderCallContext,
    index: number,
  ): Promise<{ path: string }> {
    const target = resolveTransferUrl(rawResultUrl, this.options.baseUrl, 'download')
    const headers = transferHeaders(undefined, target, this.options.baseUrl, context.credential, 'download')

    return await executeWithRetry({
      provider: 'self-hosted-v1',
      operation: 'result-download',
      signal: context.signal,
      retryOptions: context.retry,
      fn: async () => {
        context.signal.throwIfAborted()

        const controller = new AbortController()
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          controller.abort(new DOMException(`Download timed out after ${String(context.timeoutMs)}ms`, 'TimeoutError'))
        }, context.timeoutMs)
        const onParentAbort = (): void => { controller.abort(context.signal.reason) }
        context.signal.addEventListener('abort', onParentAbort, { once: true })

        try {
          let response: Response
          try {
            response = await fetch(target.toString(), { method: 'GET', headers, signal: controller.signal, redirect: 'error' })
          } catch (error: unknown) {
            if (context.signal.aborted) throw new MinerUError(failure('CANCELLED', 'Download was cancelled', true))
            if (timedOut) {
              throw new MinerUError(failure('RESULT_DOWNLOAD_FAILED', `Result download timed out after ${String(context.timeoutMs)}ms`, true, { provider: 'self-hosted-v1' }), { http: { status: 408 } })
            }
            const message = error instanceof Error ? error.message : String(error)
            throw new MinerUError(failure('RESULT_DOWNLOAD_FAILED', `Failed to download result archive: ${message}`, true, { provider: 'self-hosted-v1' }))
          }

          if (response.status !== 200) {
            let errorBody = ''
            try {
              errorBody = await readBoundedResponseText(response, DOWNLOAD_ERROR_BODY_BYTES, controller.signal)
            } catch {
              if (response.body) { try { await response.body.cancel() } catch {} }
            }
            const secrets = [context.credential ?? '']
            const detail = extractErrorDetail(errorBody, 'self-hosted-v1')
            const providerCode = safeProviderCode(detail.code, secrets)
            throw new MinerUError(
              failure(
                'RESULT_DOWNLOAD_FAILED',
                `Failed to download result archive, HTTP status ${String(response.status)}${detail.message ? `: ${sanitizeDiagnostic(detail.message, secrets)}` : ''}`,
                isRetryableHttpStatus(response.status),
                { provider: 'self-hosted-v1', ...(providerCode === undefined ? {} : { providerCode }) },
              ),
              { http: { status: response.status, retryAfterMs: parseRetryAfter(response.headers.get('retry-after')) } },
            )
          }
          const body = response.body
          if (body === null) {
            throw new MinerUError(failure('RESULT_DOWNLOAD_FAILED', 'Result archive response body is empty', false, { provider: 'self-hosted-v1' }))
          }

          const nodeStream = Readable.fromWeb(body as NodeWebReadableStream<Uint8Array>)
          let bodyFailed = false
          const onBodyError = (): void => { bodyFailed = true }
          nodeStream.once('error', onBodyError)
          try {
            return await sink.writeTemporary(`result-${String(index)}.zip`, nodeStream, context.limits.maxZipDownloadBytes)
          } catch (error: unknown) {
            try { nodeStream.destroy() } catch { /* already failed */ }
            if (context.signal.aborted) throw new MinerUError(failure('CANCELLED', 'Download was cancelled', true))
            if (error instanceof MinerUError) throw error
            const message = error instanceof Error ? error.message : String(error)
            if (bodyFailed) {
              throw new MinerUError(failure(
                'RESULT_DOWNLOAD_FAILED',
                `Result archive transfer was interrupted after HTTP 200: ${message}`,
                true,
                { provider: 'self-hosted-v1' },
              ), { http: timedOut ? { status: 408 } : undefined })
            }
            throw new MinerUError(failure(
              'RESULT_DOWNLOAD_FAILED',
              `Failed to stage the downloaded result archive: ${message}`,
              false,
              { provider: 'self-hosted-v1' },
            ))
          } finally {
            nodeStream.removeListener('error', onBodyError)
          }
        } finally {
          clearTimeout(timer)
          context.signal.removeEventListener('abort', onParentAbort)
        }
      },
    })
  }

  private async requestJson<T>(
    method: string,
    path: string,
    body: BodyInit | undefined,
    headers: Record<string, string>,
    context: ProviderCallContext,
    acceptedStatuses: readonly number[] = [200],
    options?: { operation?: ProviderRetryOperation; retry?: boolean },
  ): Promise<T> {
    return await this.options.client.requestJson<T>({
      method,
      path,
      ...(body === undefined ? {} : { body }),
      headers,
      context,
      acceptedStatuses,
      operation: options?.operation,
      retry: options?.retry,
    })
  }
}

function isRefreshableDownloadError(error: unknown): boolean {
  if (!(error instanceof MinerUError) || error.failure.code !== 'RESULT_DOWNLOAD_FAILED') return false
  const status = error.http?.status
  return typeof status === 'number' && REFRESHABLE_DOWNLOAD_STATUSES.has(status)
}

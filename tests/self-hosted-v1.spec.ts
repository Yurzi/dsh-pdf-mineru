import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, onTestFinished } from 'vitest'
import type { ServerResponse } from 'node:http'
import { asProviderConfigId, createFileId } from '../src/domain/ids.js'
import { MinerUError } from '../src/domain/errors.js'
import type { CanonicalParseRequest, ParseMethod, PreparedSourceFile } from '../src/domain/request.js'
import type { ProviderJobRef, ProviderSubmittedFile } from '../src/providers/contract.js'
import type { SelfHostedTier, SelfHostedV1Config } from '../src/config/model.js'
import { computeCacheKey } from '../src/domain/cache-key.js'
import { defaultMinerUConfig } from '../src/config/parse.js'
import { SelfHostedLegacyV2Provider } from '../src/providers/self-hosted-legacy-v2/index.js'
import {
  isSelfHostedV1Health, mapSelfHostedV1FileState, mapSelfHostedV1JobState, SelfHostedV1Provider,
} from '../src/providers/self-hosted-v1/index.js'
import { canonicalizeLayoutDocument, canonicalizeStructuredContent } from '../src/providers/self-hosted-v1/canonical-artifacts.js'
import { isInsecureCrossOriginUpload, isSameOriginUrl, mimeTypeForName } from '../src/providers/self-hosted-v1/upload.js'
import { createProvider } from '../src/providers/registry.js'
import { ParseService } from '../src/service/parse-service.js'
import { SharedOperationRegistry } from '../src/service/shared-operations.js'
import { StorageAccessGate } from '../src/storage/access-gate.js'
import { StoragePaths } from '../src/storage/paths.js'
import { ProcessLock } from '../src/storage/process-lock.js'
import { ResultRepository } from '../src/storage/result-repository.js'
import { artifactsForProvider } from '../src/source/prepared-source.js'
import { testPng } from './fixtures/png.js'
import { deferred, fakeUpstream, type Deferred, type FakeUpstream, type RecordedRequest } from './support/http-fake.js'
import {
  RecordingSink, SHA256_A, SHA256_B, callContext, canonicalFile, canonicalRequest, preparedSource, zip,
  type CallContextOptions,
} from './support/provider-context.js'

const TASK_ARTIFACTS = ['markdown', 'layout', 'content-list', 'images'] as const
const ALL_ARTIFACTS = ['markdown', 'layout', 'model-output', 'content-list', 'images'] as const
const SERVER_VERSION = '4.2.3'
const serverError = { error: { code: 'internal_error', message: 'boom' } }

interface ScriptedV1Error { readonly status: number; readonly error: Readonly<Record<string, unknown>> }
const v1Error = (status: number, code: string, message: string, param?: string): ScriptedV1Error =>
  ({ status, error: { code, message, ...(param === undefined ? {} : { param }) } })
const ENGINE_DEAD = v1Error(503, 'engine_dead', 'CUDA error: an illegal memory access was encountered')

const TASKS_HEALTH = {
  status: 'ok', version: SERVER_VERSION,
  features: { task_output_formats: ['default', 'docx', 'html', 'latex'], sources: ['upload', 'url'] },
} as const
const JOBS_HEALTH = {
  status: 'ok', version: '4.0.12',
  features: { output_formats: ['markdown', 'middle_json', 'structured_content', 'zip'], sources: ['file_id', 'url', 'inline'] },
} as const

/** Scripted MinerU 4.1+ Tasks deployment on top of the loopback fake. */
class V1Mock {
  legacyOnly = false
  v1HealthBody: unknown
  tiersStatus = 200
  taskCreateFailures = 0
  cacheHit = false
  uploadUrlHost: string | undefined
  uploadHeaders: Record<string, string> | undefined
  uploadPutStatus = 200
  uploadPutFailures = 0
  uploadPutErrorBody: string | undefined
  uploadPutArrived: Deferred | undefined
  archive: Buffer | undefined
  archiveStatus = 200
  archiveFailures = 0
  archiveBreaks = 0
  archiveStalled: Deferred | undefined
  /** First N downloads of the original result URL fail; later task snapshots use refreshedResultPath. */
  expiredResultDownloads = 0
  renewResultUrl = false
  refreshedResultPath = '/v1/files/file_up_1/content?sig=renewed'
  taskStatus = 'pending'
  taskFiles: readonly Record<string, unknown>[] | undefined
  errors: Partial<Record<string, ScriptedV1Error>> = {}
  #upstream!: FakeUpstream

  static async start(configure: (mock: V1Mock) => void = () => {}): Promise<V1Mock> {
    const mock = new V1Mock()
    configure(mock)
    mock.#upstream = await fakeUpstream({ '*': (request, res) => mock.#route(request, res) })
    return mock
  }

  get url(): string { return this.#upstream.url }
  get requests(): readonly RecordedRequest[] { return this.#upstream.requests }
  requestsFor(path: string): readonly RecordedRequest[] { return this.#upstream.requestsFor(path) }
  uploads(): readonly RecordedRequest[] { return this.requests.filter(request => request.method === 'PUT') }
  downloads(): readonly RecordedRequest[] {
    return this.requests.filter(request => request.method === 'GET' && request.url.startsWith('/v1/files/'))
  }
  taskCreates(): readonly RecordedRequest[] {
    return this.requests.filter(request => request.method === 'POST' && request.url === '/v1/tasks')
  }
  taskBody(): Record<string, unknown> { return JSON.parse(this.taskCreates()[0]!.body.toString('utf8')) as Record<string, unknown> }

  #json(res: ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  }

  #resultPath(fileId = 'file_up_1'): string {
    return this.expiredResultDownloads > 0 ? '/v1/files/file_up_1/content' : `/v1/files/${fileId}/content`
  }

  #fileEntry(status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const fileId = typeof extra.file_id === 'string' ? extra.file_id : 'file_up_1'
    return {
      file_id: fileId, file_name: 'doc.pdf', status,
      ...(status === 'completed' ? { result_url: `${this.url}${this.#resultPath(fileId)}` } : {}),
      ...extra,
    }
  }

  #taskPayload(): Record<string, unknown> {
    const status = this.taskStatus
    return {
      task_id: 'task_1', status, created_at: '2026-10-29T00:00:00Z', output_formats: ['default'],
      progress: { completed: status === 'completed' ? 1 : 0, failed: 0, total: 1 },
      files: this.taskFiles ?? [this.#fileEntry(status)],
    }
  }

  #createPayload(): Record<string, unknown> {
    if (this.cacheHit) {
      return {
        task_id: 'task_1', status: 'pending',
        files: [{ file_id: 'file_dedup', file_name: 'doc.pdf', status: 'pending' }],
      }
    }
    const host = this.uploadUrlHost ?? new URL(this.url).host
    return {
      task_id: 'task_1', status: 'waiting-file',
      files: [{
        file_id: 'file_up_1', file_name: 'doc.pdf', status: 'waiting-file',
        upload: {
          url: `http://${host}/v1/tasks/task_1/uploads/file_up_1`,
          headers: this.uploadHeaders ?? { 'Content-Type': 'application/pdf' },
          expires_at: 1_800_000_000,
        },
      }],
    }
  }

  #sendArchive(res: ServerResponse): void {
    if (this.archiveFailures > 0 && this.archiveFailures--) return this.#json(res, 500, serverError)
    if (this.expiredResultDownloads > 0) {
      this.expiredResultDownloads--
      this.renewResultUrl = true
      return this.#json(res, 403, { error: { code: 'invalid_request', message: 'Signature expired' } })
    }
    if (this.archiveStatus !== 200 || this.archive === undefined) {
      return this.#json(res, this.archiveStatus, { error: { code: 'file_not_found', message: 'File file_up_1 not found' } })
    }
    const half = this.archive.subarray(0, Math.max(1, Math.floor(this.archive.byteLength / 2)))
    const partial = (): void => { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(this.archive!.byteLength) }) }
    if (this.archiveBreaks > 0 && this.archiveBreaks--) {
      partial()
      return void res.write(half, () => res.destroy())
    }
    if (this.archiveStalled !== undefined) {
      const stalled = this.archiveStalled
      partial()
      return void res.write(half, () => stalled.resolve())
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    return void res.end(this.archive)
  }

  #route({ method, url }: RecordedRequest, res: ServerResponse): void {
    const key = `${method} ${url}`
    const scripted = this.errors[key]
    if (scripted !== undefined) return this.#json(res, scripted.status, { error: scripted.error })
    if (key === 'GET /v1/health') {
      if (this.legacyOnly) return this.#json(res, 404, { detail: 'Not Found' })
      return this.#json(res, 200, this.v1HealthBody ?? TASKS_HEALTH)
    }
    if (key === 'GET /health') return this.#json(res, 404, { detail: 'Not Found' })
    if (key === 'GET /v1/tiers') {
      if (this.tiersStatus !== 200) return this.#json(res, this.tiersStatus, { error: { code: 'invalid_api_key', message: 'Invalid or missing API key' } })
      return this.#json(res, 200, { object: 'list', data: ['flash', 'standard', 'advanced'].map(id => ({ id, description: `${id} parsing`, current_model: `mineru-${SERVER_VERSION}` })) })
    }
    if (key === 'POST /v1/tasks') {
      if (this.taskCreateFailures > 0 && this.taskCreateFailures--) return this.#json(res, 500, serverError)
      return this.#json(res, 202, this.#createPayload())
    }
    if (key === 'PUT /v1/tasks/task_1/uploads/file_up_1') {
      if (this.uploadPutFailures > 0 && this.uploadPutFailures--) {
        if (this.uploadPutErrorBody === undefined) return this.#json(res, 500, serverError)
        res.writeHead(500, { 'content-type': 'application/json' })
        return void res.end(this.uploadPutErrorBody)
      }
      if (this.uploadPutArrived !== undefined) return this.uploadPutArrived.resolve()
      res.writeHead(this.uploadPutStatus)
      return void res.end()
    }
    if (key === 'GET /v1/tasks/task_1') {
      const payload = this.#taskPayload()
      if (this.renewResultUrl && Array.isArray(payload.files)) {
        const files = payload.files.map((file, index) => (
          index === 0 && file.status === 'completed'
            ? { ...file, result_url: `${this.url}${this.refreshedResultPath}` }
            : file
        ))
        return this.#json(res, 200, { ...payload, files })
      }
      return this.#json(res, 200, payload)
    }
    if (method === 'GET' && url.startsWith('/v1/files/')) return this.#sendArchive(res)
    this.#json(res, 404, { detail: 'Not Found' })
  }
}

/** A MinerU 4.1+ default result archive: no model_output.json. */
const v1Archive = (): Promise<Buffer> => zip({
  'markdown.md': '<a id="title"></a>\n# Title\n\n![](images/page_0_image_1.png)\n\n<a id="fig-1"></a>\nFigure 1: demo\n',
  'middle_json.json': JSON.stringify({
    schema: 'docvortex.middle', schema_version: '2.0',
    metadata: { file_suffix: 'pdf', producer: { name: 'mineru', version: SERVER_VERSION } },
    extensions: { mineru: { tier: 'standard', parse_mode: 'auto' } },
    pages: [{ page_idx: 0, blocks: [] }, { page_idx: 1, blocks: [] }],
    is_full_document: true,
  }),
  'structured_content.json': JSON.stringify({
    pages: [{
      page_idx: 0,
      blocks: [
        { type: 'doc_title', bbox: [0, 0, 1, 1], level: 1, anchor: 'title', content: 'Title' },
        { type: 'text', bbox: [0, 0, 1, 1], content: 'Body' },
        {
          type: 'image', bbox: [0, 0, 1, 1], content: '',
          captions: [{ bbox: [0, 0, 1, 1], anchor: 'fig-1', content: 'Figure 1: demo' }], footnotes: [],
          image_source: 'images/page_0_image_1.png',
        },
      ],
    }],
    metadata: { file_suffix: 'pdf', producer: { name: 'mineru', version: SERVER_VERSION } },
    is_full_document: true,
  }),
  'images/page_0_image_1.png': testPng(8, 8),
})

function v1(config: Partial<SelfHostedV1Config> & { baseURL: string }): SelfHostedV1Provider {
  return new SelfHostedV1Provider({
    id: asProviderConfigId('mp_self_hosted_v1'), type: 'self-hosted-v1', ocrMode: 'auto', tier: 'standard', allowInsecureHttp: true, ...config,
  })
}

function v1Request(file: PreparedSourceFile, semantics: Partial<CanonicalParseRequest['semantics']> = {}): CanonicalParseRequest {
  return canonicalRequest({
    files: [file], requiredArtifacts: [...TASK_ARTIFACTS],
    semantics: { model: 'pipeline', ocr: false, parseMethod: 'auto', language: 'auto', formula: false, table: false, ...semantics },
  })
}

async function v1Submission(configure?: (mock: V1Mock) => void, config: Partial<SelfHostedV1Config> = {}) {
  const mock = await V1Mock.start(configure)
  const provider = v1({ baseURL: mock.url, ...config })
  const file = await preparedSource('doc.pdf', '%PDF-1.4 report content')
  const submit = (context: CallContextOptions = {}, semantics: Partial<CanonicalParseRequest['semantics']> = {}) =>
    provider.submit(v1Request(file, semantics), [file], callContext(context))
  return { mock, provider, file, submit }
}

const ONE_FILE: readonly ProviderSubmittedFile[] = [{ dataId: 'file_up_1', fileId: createFileId(SHA256_A), name: 'doc.pdf' }]
const taskRef = (files = ONE_FILE): ProviderJobRef => ({ provider: 'self-hosted-v1', taskId: 'task_1', files })
const TWO_FILES: readonly ProviderSubmittedFile[] = [...ONE_FILE, { dataId: 'file_up_2', fileId: createFileId(SHA256_B), name: 'doc2.pdf' }]
const engineDeadFiles = () => [
  { file_id: 'file_up_1', file_name: 'doc.pdf', status: 'completed', result_url: 'http://127.0.0.1/v1/files/file_up_1/content' },
  { file_id: 'file_up_2', file_name: 'doc2.pdf', status: 'failed', error: { code: 'engine_dead', message: ENGINE_DEAD.error.message } },
]

describe('SelfHostedV1Provider — MinerU 4.1+ Tasks API', () => {
  describe('compatibility and cache isolation', () => {
    const request = canonicalRequest({ files: [canonicalFile('doc.pdf')], requiredArtifacts: [...TASK_ARTIFACTS] })
    const key = (config: Partial<SelfHostedV1Config>) => v1({ baseURL: 'https://secret-internal-host:8000/api/', tier: undefined, ...config }).compatibilityKey(request)

    it('keys only endpoint, configured version and tier, never secrets', () => {
      const base = key({})
      expect(base).toMatch(/^self-hosted-v1:[a-f0-9]{24}$/)
      expect(base).not.toContain('secret-internal-host')
      expect(key({ baseURL: 'https://secret-internal-host:8000/api', id: asProviderConfigId('mp_other'), apiKeyEnv: 'OTHER_SECRET', configuredVersion: 'v1' })).toBe(base)
      for (const changed of [{ configuredVersion: 'jobs' }, { baseURL: 'https://secret-internal-host:8000/other' }, { baseURL: 'https://other-host:8000/api' }]) {
        expect(key(changed)).not.toBe(base)
      }
    })

    it('isolates cached results by explicit tier, including the server default', () => {
      const tiers = [undefined, 'flash', 'basic', 'standard', 'advanced'] as const
      const cacheKeys = tiers.map(tier => computeCacheKey(request, request.files[0]!, key({ tier })))
      expect(new Set(cacheKeys).size).toBe(tiers.length)
    })

    it('never shares cache identity with legacy on the same endpoint and version', () => {
      const baseURL = 'https://mineru.example.com'
      const v1Key = v1({ baseURL, configuredVersion: 'same', tier: undefined }).compatibilityKey(request)
      const legacyKey = new SelfHostedLegacyV2Provider({
        id: asProviderConfigId('mp_legacy'), type: 'self-hosted-legacy-v2', baseURL, configuredVersion: 'same', modelMap: { pipeline: 'pipeline' },
      }).compatibilityKey(request)
      expect(v1Key).not.toBe(legacyKey)
      expect(computeCacheKey(request, request.files[0]!, v1Key)).not.toBe(computeCacheKey(request, request.files[0]!, legacyKey))
    })

    it('omits model-output from the Tasks artifact contract, which changes the cache key', () => {
      expect(artifactsForProvider('self-hosted-v1')).toEqual([...TASK_ARTIFACTS])
      expect(artifactsForProvider('official-v4')).toEqual([...ALL_ARTIFACTS])
      const file = canonicalFile('doc.pdf')
      const withoutModel = canonicalRequest({ files: [file], requiredArtifacts: [...TASK_ARTIFACTS] })
      const withModel = canonicalRequest({ files: [file], requiredArtifacts: [...ALL_ARTIFACTS] })
      const compatibility = key({})
      expect(computeCacheKey(withoutModel, file, compatibility)).not.toBe(computeCacheKey(withModel, file, compatibility))
    })
  })

  describe('protocol helpers', () => {
    it.each([
      ['doc.pdf', 'application/pdf'], ['SCAN.PNG', 'image/png'],
      ['report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['unknown.bin', 'application/octet-stream'], ['noext', 'application/octet-stream'],
    ])('maps %s to upload MIME type %s', (name, mime) => {
      expect(mimeTypeForName(name)).toBe(mime)
    })

    it.each([
      ['waiting-file', 'queued'], ['queued', 'queued'], ['pending', 'queued'],
      ['running', 'processing'], ['partial', 'partially-completed'], ['canceled', 'failed'],
    ])('maps task status %s to %s', (raw, state) => { expect(mapSelfHostedV1JobState(raw)).toBe(state) })

    it('maps file statuses including waiting-file and rejects unknown or missing statuses', () => {
      expect(mapSelfHostedV1FileState('waiting-file')).toBe('queued')
      expect(mapSelfHostedV1FileState('completed')).toBe('completed')
      expect(mapSelfHostedV1FileState('canceled')).toBe('failed')
      expect(() => mapSelfHostedV1JobState('mystery')).toThrow(MinerUError)
      expect(() => mapSelfHostedV1FileState(undefined)).toThrow(MinerUError)
    })

    it.each([
      [{ status: 'ok', version: SERVER_VERSION, features: {} }, true],
      [{ version: SERVER_VERSION }, true],
      [{ status: 'unhealthy', version: SERVER_VERSION }, true],
      [{ status: 'ok', version: '4.0.12', features: JOBS_HEALTH.features }, true],
      [{ status: 'healthy', version: '3.4.4', protocol_version: 2 }, false],
      [{ status: 'ok', version: '3.4.4', queued_tasks: 0 }, false],
      [{ detail: 'Not Found' }, false],
      [{ status: 'ok' }, false],
      [[], false],
      [null, false],
    ])('recognizes a 4.x health document %j as %s', (body, expected) => {
      expect(isSelfHostedV1Health(body)).toBe(expected)
    })

    it('classifies same-origin and insecure cross-origin transfer URLs', () => {
      const https = new URL('https://mineru.example.com:8443/api')
      expect(isSameOriginUrl(new URL('https://mineru.example.com:8443/v1/tasks/x/uploads/y'), https)).toBe(true)
      expect(isInsecureCrossOriginUpload(new URL('http://files.example.com/upload'), https)).toBe(true)
      expect(isInsecureCrossOriginUpload(new URL('https://files.example.com/upload'), https)).toBe(false)
    })

    it('flattens structured content into canonical content-list entries', () => {
      const blocks = canonicalizeStructuredContent({
        pages: [{
          page_idx: 2,
          blocks: [
            { type: 'paragraph_title', level: 2, content: 'Section' },
            { type: 'image', image_source: 'images/a.png', captions: [{ content: 'A figure' }] },
          ],
        }],
      })
      expect(blocks).toEqual([
        expect.objectContaining({ type: 'title', page_idx: 2, text_level: 2, content: 'Section' }),
        expect.objectContaining({ type: 'image', page_idx: 2, img_path: 'images/a.png', image_caption: ['A figure'] }),
      ])
    })

    it('aliases V1 layout pages onto pdf_info and leaves canonical or unrelated documents untouched', () => {
      expect(canonicalizeLayoutDocument({ metadata: {}, pages: [{ page_idx: 0 }, { page_idx: 1 }] })?.pdf_info).toEqual([{ page_idx: 0 }, { page_idx: 1 }])
      expect(canonicalizeLayoutDocument({ pdf_info: [{ page_idx: 0 }] })).toBeUndefined()
      expect(canonicalizeLayoutDocument({ metadata: {} })).toBeUndefined()
      for (const document of [[{ type: 'text', text: 'x' }], { pdf_info: [] }, null]) expect(canonicalizeStructuredContent(document)).toBeUndefined()
    })
  })

  describe('probe', () => {
    it('probes Tasks health then tiers and reports version, credential and deployment capabilities', async () => {
      const mock = await V1Mock.start()
      const result = await v1({ baseURL: mock.url, apiKeyEnv: 'MINERU_API_KEY' }).probe(callContext({ credential: 'sk-secret' }))
      expect(result).toMatchObject({
        available: true, provider: 'self-hosted-v1', authentication: 'valid', protocolVersion: 'v1', serverVersion: SERVER_VERSION,
        availableTiers: ['flash', 'standard', 'advanced'],
        outputFormats: ['default', 'docx', 'html', 'latex'], sourceTypes: ['upload', 'url'],
      })
      expect(mock.requests.map(request => request.url)).toEqual(['/v1/health', '/v1/tiers'])
      expect(mock.requestsFor('/v1/tiers')[0]?.headers.authorization).toBe('Bearer sk-secret')
    })

    it('rejects a MinerU 4.0.x Jobs deployment with an upgrade diagnostic', async () => {
      const mock = await V1Mock.start(m => { m.v1HealthBody = JOBS_HEALTH })
      expect(await v1({ baseURL: mock.url }).probe(callContext())).toMatchObject({
        available: false, provider: 'self-hosted-v1',
        diagnostics: 'This server speaks the MinerU 4.0.x Jobs API, which is no longer supported. Upgrade the deployment to MinerU 4.1 or later (Tasks API).',
      })
      expect(mock.taskCreates()).toHaveLength(0)
    })

    it('reports an invalid credential when the tiers endpoint rejects it', async () => {
      const mock = await V1Mock.start(m => { m.tiersStatus = 401 })
      expect(await v1({ baseURL: mock.url }).probe(callContext({ credential: 'bad-key' }))).toMatchObject({
        available: false, authentication: 'invalid', protocolVersion: 'v1',
        diagnostics: 'Authentication failed (401): invalid_api_key: Invalid or missing API key',
      })
    })

    it.each<[string, ScriptedV1Error]>([
      ['a latched engine failure', ENGINE_DEAD],
      ['a failed model preload', v1Error(503, 'model_preload_device_unavailable', 'CUDA is not available.')],
      ['a Router without healthy workers', v1Error(503, 'upstream_unavailable', 'No healthy MinerU V1 upstream is available')],
    ])('reports %s with its upstream error code from a typeless error envelope', async (_label, health) => {
      const mock = await V1Mock.start(m => { m.errors['GET /v1/health'] = health })
      expect(await v1({ baseURL: mock.url }).probe(callContext({ credential: 'sk-secret' }))).toMatchObject({
        available: false, provider: 'self-hosted-v1', authentication: 'unknown', protocolVersion: 'v1',
        diagnostics: `MinerU server error (503): ${String(health.error.code)}: ${String(health.error.message)}`,
      })
      expect(mock.requestsFor('/v1/tiers')).toHaveLength(0)
    })

    it.each<[string, (mock: V1Mock) => void]>([
      ['an unhealthy Tasks server', m => { m.v1HealthBody = { ...TASKS_HEALTH, status: 'unhealthy' } }],
      ['a missing Tasks health route', m => { m.legacyOnly = true }],
      ['an invalid health document', m => { m.v1HealthBody = { detail: 'Not Found' } }],
    ])('reports %s unavailable without trying the legacy protocol', async (_label, configure) => {
      const mock = await V1Mock.start(configure)
      expect(await v1({ baseURL: mock.url }).probe(callContext({ credential: 'sk-secret' })))
        .toMatchObject({ available: false, provider: 'self-hosted-v1', protocolVersion: 'v1' })
      expect(mock.requestsFor('/health')).toHaveLength(0)
    })
  })

  describe('submit', () => {
    it('declares the Tasks option surface without model-output', () => {
      expect(v1({ baseURL: 'https://mineru.example.com' }).capabilities).toMatchObject({
        models: ['pipeline'], parseMethods: ['auto', 'txt', 'ocr'], supportsOcr: true,
        supportsLanguage: false, supportsFormula: false, supportsTable: false,
        supportedArtifacts: ['markdown', 'layout', 'content-list', 'images'],
      })
    })

    it('discovers, creates a task and PUTs bytes only when the file is waiting-file', async () => {
      const { mock, file, submit } = await v1Submission()
      const submission = await submit({ credential: 'sk-secret' })

      expect(submission).toMatchObject({ ref: { provider: 'self-hosted-v1', taskId: 'task_1', files: [{ dataId: 'file_up_1' }] }, state: 'queued', files: [{ state: 'queued' }] })
      expect(mock.requests.map(request => `${request.method} ${request.url}`)).toEqual([
        'GET /v1/health', 'GET /v1/tiers', 'POST /v1/tasks', 'PUT /v1/tasks/task_1/uploads/file_up_1', 'GET /v1/tasks/task_1',
      ])
      expect(mock.requests.every(request => request.headers.authorization === 'Bearer sk-secret')).toBe(true)
      expect(mock.taskBody()).toEqual({
        files: [{ file_name: 'doc.pdf', bytes: file.bytes, sha256sum: file.sha256 }],
        tier: 'standard', ocr_mode: 'auto', output_formats: ['default'],
      })
      const upload = mock.uploads()[0]!
      expect(upload.headers['content-type']).toBe('application/pdf')
      expect(Number(upload.headers['content-length'])).toBe(file.bytes)
      expect(upload.headers['transfer-encoding']).toBeUndefined()
      expect(upload.body.toString('utf8')).toBe('%PDF-1.4 report content')
    })

    it('accepts a 204 upload response', async () => {
      const { submit } = await v1Submission(m => { m.uploadPutStatus = 204 })
      await expect(submit()).resolves.toMatchObject({ ref: { taskId: 'task_1' } })
    })

    it.each<[ParseMethod, ParseMethod]>([['auto', 'ocr'], ['txt', 'ocr'], ['ocr', 'txt']])(
      'sends the canonical %s OCR mode (profile default %s) without legacy fields or fallback', async (parseMethod, profileMode) => {
        const { mock, submit } = await v1Submission(undefined, { ocrMode: profileMode, tier: undefined })
        await submit({}, { parseMethod, ocr: parseMethod === 'ocr' })
        expect(mock.taskBody()).toEqual({
          files: [expect.objectContaining({ file_name: 'doc.pdf' })], ocr_mode: parseMethod, output_formats: ['default'],
        })
        expect(mock.requestsFor('/health')).toHaveLength(0)
        expect(mock.requestsFor('/v1/parse/jobs')).toHaveLength(0)
      })

    it.each<[SelfHostedTier | undefined, string | undefined, Record<string, unknown>]>([
      ['advanced', undefined, { tier: 'advanced' }],
      [undefined, '2-4,7', { files: [expect.objectContaining({ page_range: '2-4,7' })] }],
    ])('submits the configured tier %s and page range %s', async (tier, pages, expected) => {
      const { mock, provider, file, submit } = await v1Submission(undefined, { tier })
      await submit({}, pages === undefined ? {} : { pages })
      expect(mock.taskBody()).toMatchObject(expected)
      if (tier === undefined) expect(mock.taskBody()).not.toHaveProperty('tier')
      expect(provider.compatibilityKey(v1Request(file))).toBe(v1({ baseURL: mock.url, tier }).compatibilityKey(v1Request(file)))
    })

    it.each([
      ['default task output', { task_output_formats: ['docx'], sources: ['upload', 'url'] }],
      ['upload sources', { task_output_formats: ['default'], sources: ['url'] }],
    ])('rejects a deployment without %s before creating a task', async (_label, features) => {
      const { mock, submit } = await v1Submission(m => { m.v1HealthBody = { status: 'ok', version: SERVER_VERSION, features } })
      await expect(submit()).rejects.toMatchObject({ failure: { code: 'UNSUPPORTED_OPTION' } })
      expect(mock.taskCreates()).toHaveLength(0)
    })

    it('rejects an unavailable tier and reports the deployment list without uploading', async () => {
      const { mock, provider, submit } = await v1Submission(undefined, { tier: 'basic' })
      expect(await provider.probe(callContext())).toMatchObject({ available: false, availableTiers: ['flash', 'standard', 'advanced'] })
      await expect(submit()).rejects.toMatchObject({ failure: { code: 'UNSUPPORTED_OPTION' } })
      expect(mock.taskCreates()).toHaveLength(0)
    })

    it('stops before creating a task when the engine has died', async () => {
      const { mock, submit } = await v1Submission(m => { m.errors['GET /v1/health'] = ENGINE_DEAD })
      await expect(submit({ credential: 'sk-secret' })).rejects.toMatchObject({
        failure: { code: 'PROVIDER_UNAVAILABLE', provider: 'self-hosted-v1', providerCode: 'engine_dead', message: expect.stringContaining('engine_dead: CUDA error') },
      })
      expect(mock.requests.every(request => request.url === '/v1/health')).toBe(true)
    })

    it('fails closed when Tasks discovery is unavailable instead of falling back', async () => {
      const { mock, submit } = await v1Submission(m => { m.legacyOnly = true })
      await expect(submit()).rejects.toMatchObject({ failure: { code: 'REMOTE_PARSE_FAILED' } })
      expect(mock.taskCreates()).toHaveLength(0)
      expect(mock.requestsFor('/v1/parse/jobs')).toHaveLength(0)
    })

    it('skips the byte transfer on a hash-preflight cache hit', async () => {
      const { mock, submit } = await v1Submission(m => { m.cacheHit = true })
      const submission = await submit()
      expect(submission).toMatchObject({ ref: { files: [{ dataId: 'file_dedup' }] }, state: 'queued' })
      expect(mock.uploads()).toHaveLength(0)
      expect(mock.taskCreates()).toHaveLength(1)
    })

    it('never forwards the API key to a cross-origin upload URL', async () => {
      const recorded: RecordedRequest[] = []
      const uploadServer = await fakeUpstream({
        '*': (request, res) => {
          recorded.push(request)
          res.writeHead(200)
          res.end()
        },
      })
      const { mock, submit } = await v1Submission(m => { m.uploadUrlHost = new URL(uploadServer.url).host })
      await submit({ credential: 'sk-secret' })
      expect(recorded).toHaveLength(1)
      expect(recorded[0]?.headers.authorization).toBeUndefined()
      expect(mock.taskCreates()[0]?.headers.authorization).toBe('Bearer sk-secret')
    })

    it('lets a service-provided Authorization header win over the API key', async () => {
      const { mock, submit } = await v1Submission(m => { m.uploadHeaders = { Authorization: 'Bearer SERVICE-TOKEN', 'Content-Type': 'application/pdf' } })
      await submit({ credential: 'sk-secret' })
      expect(mock.uploads()[0]?.headers.authorization).toBe('Bearer SERVICE-TOKEN')
    })

    it('rejects upload headers that would inject a header line', async () => {
      const { mock, submit } = await v1Submission(m => { m.uploadHeaders = { 'Content-Type': 'application/pdf\r\nX-Injected: 1' } })
      await expect(submit()).rejects.toMatchObject({ failure: { code: 'UPLOAD_FAILED' } })
      expect(mock.uploads()).toHaveLength(0)
    })

    it('keeps an unrecognized upload error body as bounded raw text', async () => {
      const { submit } = await v1Submission(m => { m.uploadPutFailures = 5; m.uploadPutErrorBody = '{"Code":"SignatureDoesNotMatch"}' })
      await expect(submit({ retry: { maxRetries: 0 } })).rejects.toMatchObject({
        failure: { code: 'UPLOAD_FAILED', message: 'Upload failed with HTTP status 500: {"Code":"SignatureDoesNotMatch"}' },
      })
    })

    it('redacts the credential from an upload error body', async () => {
      const { submit } = await v1Submission(m => { m.uploadPutFailures = 5; m.uploadPutErrorBody = JSON.stringify({ error: 'invalid key sk-secret' }) })
      const error = await submit({ credential: 'sk-secret' }).then(() => undefined, (reason: unknown) => reason)
      expect(error).toBeInstanceOf(MinerUError)
      expect((error as MinerUError).failure.message).toContain('[REDACTED]')
      expect(JSON.stringify(error)).not.toContain('sk-secret')
    })

    it('does not retry the byte upload into an expired upload window', async () => {
      const { mock, submit } = await v1Submission(m => {
        m.errors['PUT /v1/tasks/task_1/uploads/file_up_1'] = v1Error(410, 'upload_expired', 'Upload window expired')
      })
      await expect(submit({ retry: { maxRetries: 2 } })).rejects.toMatchObject({
        failure: { code: 'UPLOAD_FAILED', providerCode: 'upload_expired', retryable: false },
      })
      expect(mock.uploads()).toHaveLength(1)
    })

    it('retries the idempotent byte upload with a fresh stream', async () => {
      const { mock, submit } = await v1Submission(m => { m.uploadPutFailures = 1 })
      await submit({ retry: { maxRetries: 2 } })
      expect(mock.uploads()).toHaveLength(2)
      expect(mock.taskCreates()).toHaveLength(1)
    })

    it('exhausts the upload retry budget without replaying the task creation POST', async () => {
      const { mock, submit } = await v1Submission(m => { m.uploadPutFailures = 5 })
      await expect(submit({ retry: { maxRetries: 1 } })).rejects.toMatchObject({ failure: { code: 'UPLOAD_FAILED' } })
      expect(mock.uploads().length).toBeGreaterThan(1)
      expect(mock.taskCreates()).toHaveLength(1)
    })

    it('does not retry a failed task creation POST', async () => {
      const { mock, submit } = await v1Submission(m => { m.taskCreateFailures = 3 })
      await expect(submit({ retry: { maxRetries: 2 } })).rejects.toMatchObject({ failure: { code: expect.stringMatching(/./) } })
      expect(mock.taskCreates()).toHaveLength(1)
    })

    it('aborts an in-flight byte upload as CANCELLED', async () => {
      const arrived = deferred()
      const { submit } = await v1Submission(m => { m.uploadPutArrived = arrived })
      const controller = new AbortController()
      const pending = submit({ signal: controller.signal, timeoutMs: 10_000 })
      await arrived.promise
      controller.abort()
      await expect(pending).rejects.toMatchObject({ failure: { code: 'CANCELLED' } })
    })
  })

  describe('inspect', () => {
    it.each([
      ['waiting-file', 'queued'],
      ['pending', 'queued'],
      ['running', 'processing'],
      ['completed', 'completed'],
      ['failed', 'failed'],
    ])('maps task status %s to %s', async (status, state) => {
      const mock = await V1Mock.start(m => { m.taskStatus = status })
      expect(await v1({ baseURL: mock.url }).inspect(taskRef(), callContext())).toMatchObject({ state, files: [{ state }] })
    })

    it('reports per-file upstream failures with their typeless diagnostic', async () => {
      const mock = await V1Mock.start(m => {
        m.taskStatus = 'failed'
        m.taskFiles = [{ file_id: 'file_up_1', file_name: 'doc.pdf', status: 'failed', error: { code: 'parse_failed', message: 'The document could not be parsed' } }]
      })
      expect(await v1({ baseURL: mock.url }).inspect(taskRef(), callContext())).toMatchObject({
        state: 'failed',
        files: [{ state: 'failed', failure: { code: 'REMOTE_PARSE_FAILED', providerCode: 'parse_failed', message: expect.stringContaining('parse_failed') } }],
      })
    })

    it('derives a partial result from file states when a latched engine fails the task', async () => {
      const mock = await V1Mock.start(m => { m.taskStatus = 'partial'; m.taskFiles = engineDeadFiles() })
      expect(await v1({ baseURL: mock.url }).inspect(taskRef(TWO_FILES), callContext())).toMatchObject({
        state: 'partially-completed',
        files: [{ state: 'completed' }, { state: 'failed', failure: { providerCode: 'engine_dead' } }],
      })
    })
  })

  describe('collect', () => {
    async function collectCase(configure: (mock: V1Mock) => void, artifacts: readonly string[] = TASK_ARTIFACTS) {
      const mock = await V1Mock.start(m => { m.taskStatus = 'completed'; configure(m) })
      const provider = v1({ baseURL: mock.url })
      const request = canonicalRequest({ files: [canonicalFile('doc.pdf')], requiredArtifacts: artifacts as CanonicalParseRequest['requiredArtifacts'] })
      return { mock, collection: await provider.collect(taskRef(), request, new RecordingSink(), callContext()) }
    }

    it('downloads the result_url archive and writes canonical artifacts without model-output', async () => {
      const archive = await v1Archive()
      const { collection } = await collectCase(m => { m.archive = archive })
      expect(collection.files[0]?.failure).toBeUndefined()
      expect(collection.files[0]?.artifacts.map(item => item.kind).sort()).toEqual(['content-list', 'images', 'layout', 'markdown'])
    })

    it('succeeds when the default ZIP has no model_output.json', async () => {
      const archive = await v1Archive()
      const { collection } = await collectCase(m => { m.archive = archive })
      expect(collection.files[0]?.failure).toBeUndefined()
    })

    it('fails only when a caller still requires model-output from a Tasks ZIP', async () => {
      const archive = await v1Archive()
      const { collection } = await collectCase(m => { m.archive = archive }, ALL_ARTIFACTS)
      expect(collection.files[0]?.failure).toMatchObject({
        code: 'REMOTE_PARSE_FAILED', message: expect.stringContaining('model-output'),
      })
    })

    it('returns a per-file failure instead of downloading failed results', async () => {
      const { mock, collection } = await collectCase(m => {
        m.taskFiles = [{ file_id: 'file_up_1', file_name: 'doc.pdf', status: 'failed', error: { code: 'parse_failed', message: 'unreadable' } }]
      })
      expect(collection.files[0]?.failure).toMatchObject({ providerCode: 'parse_failed' })
      expect(mock.downloads()).toHaveLength(0)
    })

    it('collects the files completed before a latched engine failed the task', async () => {
      const archive = await v1Archive()
      const mock = await V1Mock.start(m => {
        m.taskStatus = 'partial'
        m.archive = archive
      })
      mock.taskFiles = engineDeadFiles().map((file, index) => index === 0 ? { ...file, result_url: `${mock.url}/v1/files/file_up_1/content` } : file)
      const request = canonicalRequest({ files: [canonicalFile('doc.pdf'), canonicalFile('doc2.pdf', SHA256_B, 1)], requiredArtifacts: [...TASK_ARTIFACTS] })
      const collection = await v1({ baseURL: mock.url }).collect(taskRef(TWO_FILES), request, new RecordingSink(), callContext())
      expect(collection.files[0]?.failure).toBeUndefined()
      expect(collection.files).toMatchObject([
        { name: 'doc.pdf' },
        { name: 'doc2.pdf', failure: { providerCode: 'engine_dead' } },
      ])
    })

    it('reports an output already collected by server retention with its upstream code', async () => {
      const mock = await V1Mock.start(m => { m.taskStatus = 'completed'; m.archiveStatus = 404 })
      const request = canonicalRequest({ files: [canonicalFile('doc.pdf')], requiredArtifacts: [...TASK_ARTIFACTS] })
      await expect(v1({ baseURL: mock.url }).collect(taskRef(), request, new RecordingSink(), callContext({ retry: { maxRetries: 0 } })))
        .rejects.toMatchObject({ failure: { code: 'RESULT_DOWNLOAD_FAILED', providerCode: 'file_not_found' } })
    })

    it('refreshes an expired result_url once and then downloads the renewed link', async () => {
      const archive = await v1Archive()
      const { mock, collection } = await collectCase(m => { m.archive = archive; m.expiredResultDownloads = 1 })
      expect(collection.files[0]?.failure).toBeUndefined()
      expect(mock.downloads().map(request => request.url)).toEqual([
        '/v1/files/file_up_1/content',
        '/v1/files/file_up_1/content?sig=renewed',
      ])
    })

    it('keeps the upstream code of a retried archive download failure', async () => {
      const archive = await v1Archive()
      const { collection } = await collectCase(m => { m.archive = archive; m.archiveFailures = 1 })
      expect(collection.files[0]?.failure).toBeUndefined()
    })

    it('reports a persistently broken body as bounded RESULT_DOWNLOAD_FAILED', async () => {
      const archive = await v1Archive()
      const mock = await V1Mock.start(m => { m.taskStatus = 'completed'; m.archive = archive; m.archiveBreaks = 5 })
      const request = canonicalRequest({ files: [canonicalFile('doc.pdf')], requiredArtifacts: [...TASK_ARTIFACTS] })
      await expect(v1({ baseURL: mock.url }).collect(taskRef(), request, new RecordingSink(), callContext({ retry: { maxRetries: 0 } })))
        .rejects.toMatchObject({ failure: { code: 'RESULT_DOWNLOAD_FAILED' } })
    })

    it('does not retry a download that fails while staging locally', async () => {
      const archive = await v1Archive()
      const mock = await V1Mock.start(m => { m.taskStatus = 'completed'; m.archive = archive })
      const request = canonicalRequest({ files: [canonicalFile('doc.pdf')], requiredArtifacts: [...TASK_ARTIFACTS] })
      await expect(v1({ baseURL: mock.url }).collect(taskRef(), request, new RecordingSink(), callContext({
        limits: { maxZipDownloadBytes: 16, maxApiResponseBytes: 1024, maxZipEntries: 10, maxZipEntryBytes: 16, maxZipTotalBytes: 16, maxZipCompressionRatio: 200 },
      }))).rejects.toMatchObject({ failure: { code: expect.stringMatching(/RESULT_TOO_LARGE|RESULT_DOWNLOAD_FAILED/) } })
      expect(mock.downloads()).toHaveLength(1)
    })

    it('does not retry a download cancelled while its body is streaming', async () => {
      const archive = await v1Archive()
      const stalled = deferred()
      const mock = await V1Mock.start(m => { m.taskStatus = 'completed'; m.archive = archive; m.archiveStalled = stalled })
      const controller = new AbortController()
      const request = canonicalRequest({ files: [canonicalFile('doc.pdf')], requiredArtifacts: [...TASK_ARTIFACTS] })
      const pending = v1({ baseURL: mock.url }).collect(taskRef(), request, new RecordingSink(), callContext({ signal: controller.signal, timeoutMs: 10_000 }))
      await stalled.promise
      controller.abort()
      await expect(pending).rejects.toMatchObject({ failure: { code: 'CANCELLED' } })
      expect(mock.downloads()).toHaveLength(1)
    })

    it('refuses to collect while the task is still running', async () => {
      const mock = await V1Mock.start(m => { m.taskStatus = 'running' })
      const request = canonicalRequest({ files: [canonicalFile('doc.pdf')], requiredArtifacts: [...TASK_ARTIFACTS] })
      await expect(v1({ baseURL: mock.url }).collect(taskRef(), request, new RecordingSink(), callContext()))
        .rejects.toMatchObject({ failure: { code: 'RESULT_NOT_READY' } })
    })

    it('rejects an archive larger than the configured download limit', async () => {
      const archive = await v1Archive()
      const mock = await V1Mock.start(m => { m.taskStatus = 'completed'; m.archive = archive })
      const request = canonicalRequest({ files: [canonicalFile('doc.pdf')], requiredArtifacts: [...TASK_ARTIFACTS] })
      await expect(v1({ baseURL: mock.url }).collect(taskRef(), request, new RecordingSink(), callContext({
        limits: { maxZipDownloadBytes: 8, maxApiResponseBytes: 1024, maxZipEntries: 10, maxZipEntryBytes: 8, maxZipTotalBytes: 8, maxZipCompressionRatio: 200 },
      }))).rejects.toMatchObject({ failure: { code: expect.stringMatching(/RESULT_TOO_LARGE|RESULT_DOWNLOAD_FAILED/) } })
    })
  })

  describe('ParseService cache under the Tasks protocol', () => {
    it('publishes a result without model-output, then serves it as a cache hit', async () => {
      const archive = await v1Archive()
      const mock = await V1Mock.start(m => { m.archive = archive; m.taskStatus = 'completed' })
      const root = await mkdtemp(join(tmpdir(), 'mineru-v1-cache-'))
      onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
      await writeFile(join(root, 'doc.pdf'), '%PDF-1.4 report content')
      const defaults = defaultMinerUConfig()
      const v1Id = asProviderConfigId('mp_self_hosted_v1')
      const config = {
        ...defaults,
        activeProvider: v1Id,
        providers: defaults.providers.map(provider => provider.id === v1Id
          ? { ...provider, baseURL: mock.url, tier: 'standard' as const, allowInsecureHttp: true }
          : provider),
        storage: { ...defaults.storage, storageRoot: join(root, 'store'), cacheEnabled: true },
        polling: { ...defaults.polling, pollIntervalMs: 1, pollTimeoutMs: 5000, operationTimeoutMs: 10_000 },
      }
      const paths = new StoragePaths(config.storage.storageRoot)
      const lock = new ProcessLock(paths)
      const accessGate = new StorageAccessGate({ paths, lock })
      const results = new ResultRepository(paths, { maxArtifactBytes: config.limits.maxZipEntryBytes }, lock)
      const operations = new SharedOperationRegistry()
      onTestFinished(() => operations.dispose())
      const diagnostics: { phase?: string }[] = []
      const parser = new ParseService({
        createProvider, results, operations, accessGate,
        resolveCredential: async () => undefined,
        diagnostics: event => { diagnostics.push(event) },
      })

      const first = await parser.ensurePublished(join(root, 'doc.pdf'), config, new AbortController().signal)
      expect(first.source).toBe('provider')
      expect(first.manifest.request.requiredArtifacts).toEqual([...TASK_ARTIFACTS])
      expect(first.manifest.files[0]?.artifacts.map(item => item.kind)).not.toContain('model-output')
      expect(mock.taskCreates()).toHaveLength(1)

      const second = await parser.ensurePublished(join(root, 'doc.pdf'), config, new AbortController().signal)
      expect(second).toMatchObject({ source: 'cache', manifest: { id: first.manifest.id }, cacheKey: first.cacheKey })
      expect(mock.taskCreates()).toHaveLength(1)
      expect(diagnostics).toContainEqual(expect.objectContaining({ phase: 'cache-hit' }))

      expect(await results.get(first.cacheKey, [...TASK_ARTIFACTS])).toMatchObject({ id: first.manifest.id })
      // A historical request that still required model-output does not hit the new cache identity.
      expect(await results.get(first.cacheKey, [...ALL_ARTIFACTS])).toBeUndefined()
    })
  })
})

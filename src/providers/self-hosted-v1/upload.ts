import { openAsBlob } from 'node:fs'
import type { MinerUFileId } from '../../domain/ids.js'
import type { PreparedSourceFile } from '../../domain/request.js'
import { MinerUError, failure, sanitizeDiagnostic } from '../../domain/errors.js'
import { assertSourcesUnchanged } from '../../source/prepared-source.js'
import type { ProviderCallContext } from '../contract.js'
import { extractErrorDetail, safeProviderCode } from '../http/http-client.js'
import { executeWithRetry, isRetryableHttpStatus, parseRetryAfter, readBoundedResponseText } from '../http/retry.js'

const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jp2': 'image/jp2',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

function uploadFailed(
  message: string,
  retryable = false,
  details: { readonly fileId?: MinerUFileId; readonly providerCode?: string } = {},
  http?: MinerUError['http'],
): MinerUError {
  return new MinerUError(failure('UPLOAD_FAILED', message, retryable, { provider: 'self-hosted-v1', ...details }), { http })
}

export function mimeTypeForName(name: string): string {
  const match = /\.[^./\\]+$/.exec(name.toLowerCase())
  return (match === null ? undefined : EXTENSION_MIME_TYPES[match[0]]) ?? 'application/octet-stream'
}

function effectivePort(url: URL): string {
  return url.port !== '' ? url.port : (url.protocol === 'https:' ? '443' : '80')
}

/** Same scheme, host, and effective port; the only target that may receive the API key. */
export function isSameOriginUrl(target: URL, baseUrl: URL): boolean {
  return target.protocol === baseUrl.protocol
    && target.hostname.toLowerCase() === baseUrl.hostname.toLowerCase()
    && effectivePort(target) === effectivePort(baseUrl)
}

/** True when an HTTPS endpoint points the byte transfer at a cleartext origin elsewhere. */
export function isInsecureCrossOriginUpload(target: URL, baseUrl: URL): boolean {
  return target.protocol === 'http:' && baseUrl.protocol !== 'http:' && !isSameOriginUrl(target, baseUrl)
}

/**
 * Resolves a service-provided upload or result URL against the configured API base.
 * Rejects credentials-in-URL, non-HTTP(S) schemes, and HTTPS-to-cleartext cross-origin targets.
 */
export function resolveTransferUrl(raw: string, baseUrl: URL, kind: 'upload' | 'download'): URL {
  let target: URL
  try {
    target = new URL(raw, baseUrl)
  } catch {
    throw kind === 'upload'
      ? uploadFailed('MinerU server returned an invalid upload URL')
      : new MinerUError(failure('RESULT_DOWNLOAD_FAILED', 'MinerU server returned an invalid result URL', false, { provider: 'self-hosted-v1' }))
  }
  if ((target.protocol !== 'https:' && target.protocol !== 'http:') || target.username !== '' || target.password !== '') {
    throw kind === 'upload'
      ? uploadFailed('MinerU server returned an unsupported upload URL')
      : new MinerUError(failure('RESULT_DOWNLOAD_FAILED', 'MinerU server returned an unsupported result URL', false, { provider: 'self-hosted-v1' }))
  }
  if (isInsecureCrossOriginUpload(target, baseUrl)) {
    throw kind === 'upload'
      ? uploadFailed('MinerU server returned an insecure cross-origin upload URL')
      : new MinerUError(failure('RESULT_DOWNLOAD_FAILED', 'MinerU server returned an insecure cross-origin result URL', false, { provider: 'self-hosted-v1' }))
  }
  return target
}

export function transferHeaders(
  serviceHeaders: Readonly<Record<string, string>> | undefined,
  target: URL,
  baseUrl: URL,
  credential: string | undefined,
  kind: 'upload' | 'download',
): Record<string, string> {
  const headers: Record<string, string> = {}
  let serviceAuthorization = false
  for (const [key, value] of Object.entries(serviceHeaders ?? {})) {
    if (typeof value !== 'string' || /[\r\n]/.test(key) || /[\r\n]/.test(value)) {
      throw kind === 'upload'
        ? uploadFailed('MinerU server returned an invalid upload header')
        : new MinerUError(failure('RESULT_DOWNLOAD_FAILED', 'MinerU server returned an invalid result header', false, { provider: 'self-hosted-v1' }))
    }
    if (key.toLowerCase() === 'authorization') serviceAuthorization = true
    headers[key] = value
  }
  // A service-provided Authorization describes the transfer target itself and must win.
  if (isSameOriginUrl(target, baseUrl) && !serviceAuthorization
    && typeof credential === 'string' && credential.trim() !== '') {
    headers['authorization'] = `Bearer ${credential}`
  }
  return headers
}

/**
 * Streams source bytes to the service-provided upload URL. PUT is idempotent, so transient
 * failures retry with a freshly opened source file. Successful 2xx responses are accepted;
 * there is no upload-completion call in the Tasks API.
 */
export async function putSourceBytes(
  rawUploadUrl: string,
  uploadHeaders: Readonly<Record<string, string>> | undefined,
  source: PreparedSourceFile,
  context: ProviderCallContext,
  baseUrl: URL,
): Promise<void> {
  const target = resolveTransferUrl(rawUploadUrl, baseUrl, 'upload')
  const headers = transferHeaders(uploadHeaders, target, baseUrl, context.credential, 'upload')

  await executeWithRetry({
    provider: 'self-hosted-v1',
    operation: 'upload-put',
    signal: context.signal,
    retryOptions: context.retry,
    fn: async () => {
      context.signal.throwIfAborted()
      await assertSourcesUnchanged([source], context.signal)

      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort(new DOMException(`Upload timed out after ${String(context.timeoutMs)}ms`, 'TimeoutError'))
      }, context.timeoutMs)
      const onParentAbort = (): void => { controller.abort(context.signal.reason) }
      context.signal.addEventListener('abort', onParentAbort, { once: true })

      try {
        // A Blob body makes the runtime send Content-Length, which size-checking upload targets require.
        const blob = await openAsBlob(source.path)
        const requestInit: RequestInit = {
          method: 'PUT',
          headers,
          body: blob,
          signal: controller.signal,
          redirect: 'error',
        }
        let response: Response
        try {
          response = await fetch(target.toString(), requestInit)
        } catch (error: unknown) {
          if (context.signal.aborted) throw new MinerUError(failure('CANCELLED', 'Upload was cancelled', true))
          if (timedOut) {
            throw uploadFailed(`Upload to MinerU server timed out after ${String(context.timeoutMs)}ms`, true, { fileId: source.fileId }, { status: 408 })
          }
          const message = error instanceof Error ? error.message : String(error)
          throw uploadFailed(`Failed to upload source bytes: ${message}`, true, { fileId: source.fileId })
        }

        if (response.status < 200 || response.status >= 300) {
          let errorBody = ''
          try {
            errorBody = await readBoundedResponseText(response, 2048, controller.signal)
          } catch {
            if (response.body) { try { await response.body.cancel() } catch {} }
          }
          const secrets = [context.credential ?? '']
          const detail = extractErrorDetail(errorBody, 'self-hosted-v1')
          const providerCode = safeProviderCode(detail.code, secrets)
          const diagnostic = detail.message || errorBody
          throw uploadFailed(
            `Upload failed with HTTP status ${String(response.status)}${diagnostic === '' ? '' : `: ${sanitizeDiagnostic(diagnostic, secrets)}`}`,
            isRetryableHttpStatus(response.status),
            { fileId: source.fileId, ...(providerCode === undefined ? {} : { providerCode }) },
            { status: response.status, retryAfterMs: parseRetryAfter(response.headers.get('retry-after')) },
          )
        }
        if (response.body) { try { await response.body.cancel() } catch {} }
      } finally {
        clearTimeout(timer)
        context.signal.removeEventListener('abort', onParentAbort)
      }
    },
  })
}

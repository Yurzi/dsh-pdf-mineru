import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runPdfPageProcess, type PdfPageProcessRequest } from '../src/reader/page/page-renderer.js'
import { buildPdfjsArgs } from '../src/reader/page/pdfjs-backend.js'

function minimalPdf(): Buffer {
  const stream = 'BT /F1 20 Tf 20 50 Td (electron node mode) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ]
  let body = '%PDF-1.7\n'
  const offsets: number[] = []
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(body))
    body += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`
  }
  const xrefOffset = Buffer.byteLength(body)
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(body)
}

describe('local renderer process lifecycle', () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'mineru-process-test-')) })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })
  const hanging = "require('node:fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000)"
  function request(code: string, overrides: Partial<PdfPageProcessRequest> = {}): PdfPageProcessRequest {
    return { command: 'pdfjs', args: ['-e', code], cwd: root,
      signal: new AbortController().signal, timeoutMs: 2000,
      maxStdoutBytes: 1024, maxStderrBytes: 1024, ...overrides }
  }
  const childPid = async (): Promise<number> => Number(await readFile(join(root, 'pid'), 'utf8'))
  /** Resolves once the child has written its pid, i.e. it is running. */
  const startedPid = (): Promise<number> => vi.waitFor(childPid, { timeout: 2000, interval: 5 })
  function expectReaped(pid: number): void {
    expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }))
  }

  it('kills and reaps the Node child before rejecting cancellation', async () => {
    const controller = new AbortController()
    const rejection = expect(runPdfPageProcess(request(hanging, { signal: controller.signal }))).rejects.toMatchObject({ name: 'AbortError' })
    const pid = await startedPid()
    controller.abort()
    await rejection
    expectReaped(pid)
  })

  it('kills and reaps the Node child on its remaining runtime limit', async () => {
    const rejection = expect(runPdfPageProcess(request(hanging, { timeoutMs: 400 }))).rejects.toMatchObject({ kind: 'timeout' })
    const pid = await startedPid()
    await rejection
    expectReaped(pid)
  })

  it.each(['stdout', 'stderr'] as const)('terminates on bounded %s capture overflow', async stream => {
    await expect(runPdfPageProcess(request(hanging + '; process.' + stream + '.write(Buffer.alloc(2048))')))
      .rejects.toMatchObject({ kind: 'output-limit' })
    expectReaped(await childPid())
  })

  it('terminates growing PNG output and reaps before completion', async () => {
    await expect(runPdfPageProcess(request(
      hanging + "; require('node:fs').writeFileSync('page.png', Buffer.alloc(2048))",
      { watchedOutput: { path: join(root, 'page.png'), maxBytes: 1024 } },
    ))).rejects.toMatchObject({ kind: 'output-limit' })
    expectReaped(await childPid())
  })

  it('reports abnormal child exit without accepting it as successful output', async () => {
    await expect(runPdfPageProcess(request('process.exit(23)'))).resolves.toMatchObject({ exitCode: 23, signal: null })
  })

  it('passes ELECTRON_RUN_AS_NODE=1 to the pdfjs worker only when hosted on Electron while keeping env allow-listed', async () => {
    const snapshotPath = join(root, 'source.pdf')
    const outputPath = join(root, 'page.png')
    const pdf = minimalPdf()
    await writeFile(snapshotPath, pdf)

    const electronGate = 'data:text/javascript,' + encodeURIComponent([
      "if (process.env.MINERU_TEST_SECRET !== undefined) { process.stderr.write('leaked secret'); process.exit(2) }",
      "if (process.env.ELECTRON_RUN_AS_NODE !== '1') { process.stdout.write('\\r\\n'); process.exit(0) }",
    ].join('\n'))
    const args = ['--import', electronGate, ...buildPdfjsArgs(snapshotPath, outputPath, 1, pdf.byteLength)]

    const previousElectron = Object.getOwnPropertyDescriptor(process.versions, 'electron')
    const previousSecret = process.env.MINERU_TEST_SECRET
    process.env.MINERU_TEST_SECRET = 'secret'
    try {
      Reflect.deleteProperty(process.versions, 'electron')
      const plainNodeResult = await runPdfPageProcess({
        command: 'pdfjs',
        args,
        cwd: root,
        signal: new AbortController().signal,
        timeoutMs: 10_000,
        maxStdoutBytes: 4 * 1024,
        maxStderrBytes: 16 * 1024,
      })
      expect(plainNodeResult.exitCode).toBe(0)
      expect(Buffer.from(plainNodeResult.stdout).toString('utf8')).toBe('\r\n')
      expect(existsSync(outputPath)).toBe(false)

      Object.defineProperty(process.versions, 'electron', {
        value: '35.1.2',
        configurable: true,
        enumerable: true,
      })
      const electronResult = await runPdfPageProcess({
        command: 'pdfjs',
        args,
        cwd: root,
        signal: new AbortController().signal,
        timeoutMs: 10_000,
        maxStdoutBytes: 4 * 1024,
        maxStderrBytes: 16 * 1024,
      })
      expect(electronResult.exitCode).toBe(0)
      expect(Buffer.from(electronResult.stderr)).toHaveLength(0)
      expect(Buffer.from(electronResult.stdout).toString('utf8')).toBe('{"page_count":1}')
      const png = await readFile(outputPath)
      expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    } finally {
      if (previousElectron === undefined) Reflect.deleteProperty(process.versions, 'electron')
      else Object.defineProperty(process.versions, 'electron', previousElectron)
      if (previousSecret === undefined) delete process.env.MINERU_TEST_SECRET
      else process.env.MINERU_TEST_SECRET = previousSecret
    }
  })
})

import { mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { registerTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentError, AttachmentId, type AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { JobId } from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { PtcInspectableValue, PtcRuntime, type PtcJsonValue, type PtcOutput, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as PtcToolRegistry from '@deepseek-ai/dsh-tool-registry-ptc'
import ToolRuntime, { RUN_CODE_NAME, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { describe, expect, it } from 'vitest'
import { loaderFixture } from './support/loader-fixture.js'
import { publishFixtureResult, type PublishedFixture } from './support/reader-harness.js'
import { createLiveSession, testAgent, TestSessionDataService } from './support/tool-harness.js'

/**
 * Real-composition tier (DSH docs/testing.md): the app-boot Loader mounts the published Settings,
 * SystemPrompt, SessionProjections, ToolRuntime, the native executor, AgentRegistry, LocalJobRegistry
 * and WorkingDirectoryService beside the plugin. PTC agents mount their own executor and runtime.
 * MinerU HTTP never runs: a result is pre-published into the plugin's storage root, so every read is a cache hit.
 *
 * Stand-ins for packages that are not installed as devDependencies:
 * - fs: dsh-fs-local is absent; WorkingDirectoryService needs only resolve/stat/processPath.
 * - ptcRuntime: dsh-ptc-runtime-node is absent; an in-process function-body evaluator implements the
 *   published PtcRuntime Service Definition. Bindings, scheduling and ptc-dispatch events are the PTC executor's.
 */
class InProcessPtcRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'in-process-test'
  resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? '/', timeoutMs: request.timeoutMs ?? 30_000 }
  }
  async run(spec: PtcRunSpec): Promise<PtcRunResult> {
    const inspectableText = new WeakMap<object, string>()
    const output: PtcOutput[] = []
    const inspect = (...items: unknown[]) => {
      for (const item of items) {
        if (item !== null && typeof item === 'object' && inspectableText.has(item)) {
          output.push({ type: 'text', text: inspectableText.get(item)! })
        } else {
          output.push({ type: 'text', text: typeof item === 'string' ? item : JSON.stringify(item) })
        }
      }
    }
    const globals = spec.bindings.map(binding => binding.global)
    const values = spec.bindings.map(binding => {
      const wrapped: Record<string, (...args: unknown[]) => Promise<PtcJsonValue>> = Object.create(null)
      for (const [fnName, fn] of Object.entries(binding.functions)) {
        Object.defineProperty(wrapped, fnName, {
          enumerable: true,
          value: async (args: unknown, signal?: AbortSignal) => {
            const raw = await fn(args, signal)
            if (raw instanceof PtcInspectableValue) {
              inspectableText.set(raw.value, raw.text)
              return raw.value
            }
            return raw
          },
        })
      }
      return wrapped
    })
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<PtcJsonValue>
    try {
      const value = await new AsyncFunction('inspect', ...globals, spec.program)(inspect, ...values)
      return { output, ...(spec.discardCompletion ? {} : { value }) }
    } catch (error) {
      return { output, error: { kind: 'exception', message: error instanceof Error ? error.message : String(error) } }
    }
  }
}

const localFs = {
  resolve: async (path: string, options: { cwd?: string } = {}) => isAbsolute(path) ? path : resolve(options.cwd ?? '/', path),
  stat: async (target: string) => {
    const info = await stat(target).catch(() => undefined)
    return info === undefined ? undefined : { type: info.isDirectory() ? 'directory' : 'file' }
  },
  processPath: (target: string) => target,
}

async function composedHost() {
  let published!: PublishedFixture
  let project!: string
  const host = await loaderFixture({
    transport: false, hmr: false, hostStandIns: false,
    provide: ctx => { ctx.provide('fs', localFs) },
    services: [
      { id: 'system-prompt', name: 'systemPrompt', plugin: SystemPrompt },
      { id: 'session-data', name: 'sessionData', plugin: TestSessionDataService },
      { id: 'sessions', name: 'sessions', plugin: SessionStore },
      { id: 'session-projections', name: 'sessionProjections', plugin: SessionProjectionRegistry },
      { id: 'tools', name: 'tools', plugin: ToolRuntime },
      { id: 'tool-registry-native', name: 'toolRegistryNative', plugin: NativeToolRegistry },
      { id: 'agents', name: 'agents', plugin: AgentRegistry },
      { id: 'jobs', name: 'jobs', plugin: LocalJobRegistry, config: {} },
      { id: 'working-directory', name: 'workingDirectory', plugin: WorkingDirectoryService, config: { defaultDirectory: '/' } },
    ],
    configure: async (config, home) => {
      project = join(home, 'project')
      const source = join(project, 'sub', 'paper.pdf')
      await mkdir(dirname(source), { recursive: true })
      await writeFile(source, '%PDF-1.7\ncomposition fixture\n%%EOF\n')
      published = await publishFixtureResult({
        sourcePath: source, config,
        markdown: '# Results\n\nComposed evidence.\n',
        contentList: [{ type: 'text', text_level: 1, page_idx: 0, text: 'Results' }, { type: 'text', page_idx: 0, text: 'Composed evidence.' }],
      })
      return config
    },
  })
  const { ctx } = host
  // Guard against a stand-in silently replacing a published service.
  expect(ctx.tools).toBeInstanceOf(ToolRuntime)
  expect(ctx.workingDirectory).toBeInstanceOf(WorkingDirectoryService)
  expect(ctx.jobs).toBeInstanceOf(LocalJobRegistry)
  ctx.jobs.attachController('composition-controller')
  const mint = async (name: string, mode: 'native' | 'ptc', cwd = project) => {
    const session = await createLiveSession(ctx, name, cwd)
    const owner = ctx.plugin(() => {})
    const agent = testAgent(owner.ctx, session)
    await registerTestAgent(ctx, agent)
    if (mode === 'ptc') {
      await owner.ctx.plugin(Object.assign(async (inner: Context) => {
        const scoped = createScope(inner, agent).ctx
        await scoped.plugin(InProcessPtcRuntime)
        await scoped.plugin(PtcToolRegistry, {})
      }, { inject: ['tools', 'systemPrompt'] }))
    }
    return agent
  }
  let calls = 0
  const execute = async (agent: Agent, name: string, args: Record<string, unknown>): Promise<ToolExecutionResult> => {
    const callId = ToolCallId('composition-' + String(++calls))
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      agent, signal: new AbortController().signal,
    })
    expect(batch.results).toHaveLength(1)
    expect(batch.results[0]!.callId).toBe(callId)
    return batch.results[0]!.result
  }
  return { ...host, published: () => published, project: () => project, mint, execute }
}

describe('real composition with DSH tools, jobs and working directory', () => {
  it('resolves a relative file_path under the directory set by the working-directory service', async () => {
    const host = await composedHost()
    const agent = await host.mint('composition-cwd', 'native')
    const before = await host.execute(agent, 'read_pdf', { file_path: 'paper.pdf' })
    expect(before.isError).toBe(true)
    expect(await host.ctx.workingDirectory.set(agent, 'sub')).toBe(join(host.project(), 'sub'))
    const after = await host.execute(agent, 'read_pdf', { file_path: 'paper.pdf' })
    expect(after.isError).toBe(false)
    expect(after.value).toMatchObject({ result_id: host.published().resultId, source: 'cache', cache_hit: true, content_status: 'complete' })
    expect(JSON.stringify(after.value)).toContain('Composed evidence.')
  })

  it('runs async_parse_pdf as a native job whose final result summarizes the cached parse', async () => {
    const host = await composedHost()
    const agent = await host.mint('composition-job', 'native')
    await host.ctx.workingDirectory.set(agent, 'sub')
    const submitted = await host.execute(agent, 'async_parse_pdf', { file_path: 'paper.pdf' })
    expect(submitted).toMatchObject({ isError: false, value: { state: 'running' } })
    const id = JobId((submitted.value as { job_id: string }).job_id)
    expect(submitted.meta).toEqual({ job_id: id, state: 'running' })
    await host.ctx.jobs.wait(id, 5000, agent.session.id)
    const read = host.ctx.jobs.read(id, agent.session.id)
    expect(read.job).toMatchObject({ kind: 'mineru', status: 'completed', outputLimitBytes: 48_000 })
    expect(read.result).toContain('paper.pdf')
  })

  it('returns the same canonical read_pdf value natively and nested in run_code, with compact nested metadata', async () => {
    const host = await composedHost()
    const native = await host.mint('composition-native', 'native')
    const coded = await host.mint('composition-ptc', 'ptc')
    for (const agent of [native, coded]) await host.ctx.workingDirectory.set(agent, 'sub')

    // Run the native sibling after mounting PTC: an agent-local executor must not replace the deployment default.
    const direct = await host.execute(native, 'read_pdf', { file_path: 'paper.pdf' })
    expect(direct.isError).toBe(false)
    const denied = await host.execute(coded, 'read_pdf', { file_path: 'paper.pdf' })
    expect(denied.error?.info).toMatchObject({ code: 'UNKNOWN_TOOL' })

    const program = await host.execute(coded, RUN_CODE_NAME, {
      description: 'Read the fixture PDF', code: "const res = await tools.read_pdf({ file_path: 'paper.pdf' }); inspect(res); return res",
    })
    expect(program.isError).toBe(false)
    expect(program.value).toEqual({ logs: [expect.any(String)] })
    expect((program.value as { logs: string[] }).logs[0]).toContain(host.published().resultId)
    const events = coded.session.snapshotEvents()
    const dispatch = events.find(event => event.type === 'tool/ptc-dispatch')
    expect(dispatch?.data).toMatchObject({ name: 'read_pdf', isError: false })
    expect(dispatch?.data).not.toHaveProperty('error')
    expect(dispatch?.data.meta).toEqual(direct.meta)
    expect(direct.meta).toMatchObject({ result_id: host.published().resultId, cache_hit: true, has_more: false })
    expect(Buffer.byteLength(JSON.stringify(dispatch?.data.meta))).toBeLessThanOrEqual(2048)
    expect(JSON.stringify(dispatch?.data.meta)).not.toContain('Composed evidence.')
  })

  it('preserves structured WorkingDirectoryError and AttachmentError metadata through ToolRuntime', async () => {
    const host = await composedHost()
    const missingCwd = await host.mint('composition-missing-cwd', 'native', join(host.project(), 'absent-dir'))
    for (const toolName of ['read_pdf', 'async_parse_pdf'] as const) {
      const result = await host.execute(missingCwd, toolName, { file_path: 'paper.pdf' })
      expect(result.isError).toBe(true)
      expect(result.error?.info).toEqual({ name: 'WorkingDirectoryError', code: 'WORKING_DIRECTORY_UNAVAILABLE' })
    }
    expect(host.ctx.jobs.list(missingCwd.session.id)).toEqual([])

    const attachmentProvider = host.ctx.plugin((owner: Context) => {
      owner.provide('attachments', {
        fileHostPath: () => { throw new AttachmentError('stored attachment is missing', 'ATTACHMENT_NOT_FOUND') },
      } satisfies Pick<AttachmentStore, 'fileHostPath'>)
    })
    await attachmentProvider.await()
    const withAttachment = await host.mint('composition-attachment-error', 'native')
    withAttachment.session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'file', attachment: { attachmentId: AttachmentId('sha256:' + 'a'.repeat(64)), name: 'paper.pdf', bytes: 128 } }],
    }), { surfaceOp: 'append' })
    for (const toolName of ['read_pdf', 'async_parse_pdf'] as const) {
      const result = await host.execute(withAttachment, toolName, { attachment_id: 'aaaaaaaa' })
      expect(result.isError).toBe(true)
      expect(result.error?.info).toEqual({ name: 'AttachmentError', code: 'ATTACHMENT_NOT_FOUND' })
    }
    expect(host.ctx.jobs.list(withAttachment.session.id)).toEqual([])
  })
})

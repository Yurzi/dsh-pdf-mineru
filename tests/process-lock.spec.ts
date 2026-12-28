import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fork, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { ProcessLock, protocolFence, storageOwnerState, type ProcessLockScope } from '../src/storage/process-lock.js'
import { listUseRecords } from '../src/storage/access-gate.js'
import { hashHostname, hostIdentityPath, V2_FENCE_TOKEN, V3_FENCE_TOKEN } from '../src/storage/host-identity.js'
import { StoragePaths } from '../src/storage/paths.js'
import { tempRoot } from './support/storage-fixtures.js'

// Pause exactly between lstat and open, without changing the real file checks.
const interleave = vi.hoisted(() => ({ beforeOpen: undefined as ((path: string) => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      await interleave.beforeOpen?.(String(args[0]))
      return await fs.open(...args)
    },
  }
})

let compiled: string
const workers: ChildProcess[] = []
beforeAll(async () => {
  compiled = await mkdtemp(join(tmpdir(), 'mineru-lock-worker-'))
  await writeFile(join(compiled, 'package.json'), '{"type":"module"}')
  for (const module of ['storage/process-lock', 'storage/host-identity', 'domain/errors']) {
    const source = await readFile(new URL(`../src/${module}.ts`, import.meta.url), 'utf8')
    const output = join(compiled, `${module}.js`)
    await mkdir(dirname(output), { recursive: true })
    await writeFile(output, transpileModule(source, { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } }).outputText)
  }
})
afterEach(async () => {
  interleave.beforeOpen = undefined
  for (const child of workers.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
      child.kill('SIGKILL')
      await exited
    }
  }
})
afterAll(async () => { await rm(compiled, { recursive: true, force: true }) })
async function fixture(timeoutMs = 1000) {
  const root = await tempRoot('mineru-lock-')
  const paths = new StoragePaths(root)
  return { root, paths, lock: new ProcessLock(paths, { acquireTimeoutMs: timeoutMs, pollIntervalMs: 2 }) }
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done }); return { promise, resolve } }
async function until(check: () => Promise<boolean>) {
  const deadline = performance.now() + 2000
  while (!await check()) { if (performance.now() > deadline) throw new Error('Fixture synchronization timed out'); await sleep(2) }
}
function worker(root: string, mode: 'loop' | 'hold' | 'choosing', env: NodeJS.ProcessEnv = {}) {
  const child = fork(fileURLToPath(new URL('./helpers/process-lock-worker.mjs', import.meta.url)), [join(compiled, 'storage/process-lock.js'), root, mode], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, ...env } })
  workers.push(child)
  const messages: Array<{ kind: string; message?: string }> = []
  let stderr = ''
  child.stderr?.on('data', chunk => { stderr += String(chunk) })
  child.on('message', value => { messages.push(value as { kind: string; message?: string }) })
  const exited = new Promise<number | null>(resolve => child.once('exit', resolve))
  return { child, exited, async wait(kind: string) {
    await until(async () => {
      const failure = messages.find(message => message.kind === 'failure')
      if (failure !== undefined) throw new Error(failure.message)
      if (messages.some(message => message.kind === kind)) return true
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Worker exited before ${kind}: ${stderr}`)
      return false
    })
  } }
}

describe('scoped ProcessLock', () => {
  it('never treats a held instance as authority for a concurrent invocation', async () => {
    const { lock } = await fixture()
    const entered = deferred(); const release = deferred()
    let secondEntered = false
    let firstScope!: ProcessLockScope
    const first = lock.withLock(async scope => { firstScope = scope; entered.resolve(); await release.promise })
    await entered.promise
    const second = lock.withLock(async () => { secondEntered = true })
    await lock.release() // An unrelated manual release cannot release a scoped owner.
    // The first scope stays the only authority, so the queued invocation cannot have entered.
    expect(lock.isHeld()).toBe(true)
    expect(() => lock.assertScope(firstScope)).not.toThrow()
    expect(secondEntered).toBe(false)
    release.resolve()
    await Promise.all([first, second])
    expect(secondEntered).toBe(true)
  })

  it('cancels a queued waiter without releasing the owner or clogging the queue', async () => {
    const { lock } = await fixture()
    const entered = deferred(); const release = deferred()
    const first = lock.withLock(async () => { entered.resolve(); await release.promise })
    await entered.promise
    const controller = new AbortController(); const reason = new Error('Stop only this waiter')
    const second = lock.withLock(async () => { throw new Error('Cancelled waiter entered') }, controller.signal)
    const rejected = expect(second).rejects.toBe(reason)
    controller.abort(reason); await rejected
    expect(lock.isHeld()).toBe(true)
    release.resolve(); await first
    await expect(lock.withLock(async () => 42)).resolves.toBe(42)
  })

  it('bounds local contention and invalidates explicit scope tokens', async () => {
    const { lock } = await fixture(50)
    let saved!: ProcessLockScope
    await lock.withLock(async scope => {
      saved = scope; lock.assertScope(scope)
      await expect(lock.withLock(async () => undefined)).rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED' } })
      expect(() => lock.assertScope({} as ProcessLockScope)).toThrow()
    })
    expect(() => lock.assertScope(saved)).toThrow()
    await expect(lock.withLock(async () => { throw new Error('body failure') })).rejects.toThrow('body failure')
    await expect(lock.withLock(async () => true)).resolves.toBe(true)
  })

  it('does not let a later lexicographically smaller claim preempt a holder', async () => {
    const { root, lock } = await fixture(100)
    await lock.initialize()
    const id = lock.createOwnerId('c').replace(/[0-9a-f]{32}$/, 'f'.repeat(32))
    const holder = join(root, '.lock', 'claims', id)
    await mkdir(holder); await writeFile(join(holder, 'ticket'), '1')
    let entered = false
    // The contender polls for its whole deadline and times out instead of entering.
    await expect(lock.withLock(async () => { entered = true })).rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED' } })
    expect(entered).toBe(false)
    expect(await readdir(join(root, '.lock', 'claims'))).toEqual([id])
    await rm(holder, { recursive: true })
    await lock.withLock(async () => { entered = true })
    expect(entered).toBe(true)
  })

  it('publishes a permanent v3 fence and rejects legacy lock files without touching them', async () => {
    const { root, paths, lock } = await fixture()
    const legacy = JSON.stringify({ pid: process.pid, ownerToken: 'legacy', createdAt: 1, hostname: hostname() })
    await writeFile(paths.processLockFile(), legacy)
    await expect(lock.acquire()).rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED' } })
    expect(await readFile(paths.processLockFile(), 'utf8')).toBe(legacy)
    await rm(paths.processLockFile()) // Explicit fixture migration, not production automatic reclaim.
    await lock.withLock(async () => undefined)
    const fence = JSON.parse(await readFile(paths.processLockFile(), 'utf8'))
    expect(fence.hostname).not.toBe(hostname())
    expect(fence.ownerToken).toBe(V3_FENCE_TOKEN)
    expect(fence.hostname).toMatch(new RegExp(`^${V3_FENCE_TOKEN}:[0-9a-f]{64}$`))
    await expect(new ProcessLock(new StoragePaths(root)).withLock(async () => true)).resolves.toBe(true)
  })

  it('rejects symlink roots without writing through them', async () => {
    const { root } = await fixture()
    const target = join(root, 'target'); await mkdir(target)
    const alias = join(root, 'alias'); await symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(new ProcessLock(new StoragePaths(alias)).acquire()).rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED' } })
    expect(await readdir(target)).toEqual([])
  })

  it('fails closed on foreign, malformed, and unverifiable owners', async () => {
    const { root, lock } = await fixture()
    await lock.initialize()
    const id = lock.createOwnerId('c').replace(/_[0-9a-f]{64}_/, `_${'0'.repeat(64)}_`)
    const context = { ownerHostId: lock.ownerHostId, reclaimableHostIds: new Set([lock.ownerHostId]) }
    expect(storageOwnerState(id, context)).toBe('foreign')
    expect(storageOwnerState('c_invalid', context)).toBe('unknown')
    const claim = join(root, '.lock', 'claims', id)
    await mkdir(claim); await writeFile(join(claim, 'ticket'), '999')
    await expect(lock.acquire()).rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED' } })
    expect(await readFile(join(claim, 'ticket'), 'utf8')).toBe('999')
  })

  it('serializes real concurrent processes and simultaneous ticket choosers', async () => {
    const { root } = await fixture()
    await writeFile(join(root, 'counter'), '0')
    const peers = Array.from({ length: 3 }, () => worker(root, 'loop'))
    await Promise.all(peers.map(peer => peer.wait('ready')))
    peers.forEach(peer => peer.child.send('start'))
    await Promise.all(peers.map(peer => peer.wait('done')))
    expect(await Promise.all(peers.map(peer => peer.exited))).toEqual([0, 0, 0])
    expect(await readFile(join(root, 'counter'), 'utf8')).toBe('24')
    expect(await readdir(join(root, '.lock', 'claims'))).toEqual([])
  })

  it.each(['hold', 'choosing'] as const)('safely reclaims a crashed %s owner with two real contenders', async mode => {
    const { root } = await fixture()
    await writeFile(join(root, 'counter'), '0')
    const owner = worker(root, mode)
    await owner.wait('ready'); owner.child.send('start'); await owner.wait('entered')
    owner.child.kill('SIGKILL'); await owner.exited
    expect((await readdir(join(root, '.lock', 'claims'))).length).toBe(1)
    const peers = [worker(root, 'loop'), worker(root, 'loop')]
    await Promise.all(peers.map(peer => peer.wait('ready')))
    peers.forEach(peer => peer.child.send('start'))
    await Promise.all(peers.map(peer => peer.wait('done')))
    expect(await Promise.all(peers.map(peer => peer.exited))).toEqual([0, 0])
    expect(await readFile(join(root, 'counter'), 'utf8')).toBe('16')
    expect(await readdir(join(root, '.lock', 'claims'))).toEqual([])
  })


  function v2Fence(name: string) {
    return protocolFence(V2_FENCE_TOKEN, hashHostname(name))
  }
  async function writeV2Fence(root: string, name: string) {
    const paths = new StoragePaths(root)
    await writeFile(paths.processLockFile(), JSON.stringify(v2Fence(name)))
  }
  async function identityId(root: string): Promise<string> {
    return JSON.parse(await readFile(join(root, '.lock', 'host-identity'), 'utf8')).id as string
  }

  it('keeps the v3 fence valid when the kernel hostname changes', async () => {
    const { root, paths } = await fixture()
    const first = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2, hostname: () => 'office.lan' })
    await first.withLock(async () => undefined)
    const fence = await readFile(paths.processLockFile(), 'utf8')
    const hostId = await identityId(root)
    const second = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2, hostname: () => '192.168.1.20' })
    await expect(second.withLock(async () => true)).resolves.toBe(true)
    expect(await readFile(paths.processLockFile(), 'utf8')).toBe(fence)
    expect(await identityId(root)).toBe(hostId)
    expect(second.ownerHostId).toBe(hostId)
  })

  it('migrates an idle v2 fence after a hostname change and then ignores later hostname changes', async () => {
    const { root, paths } = await fixture()
    await writeV2Fence(root, 'old-wifi')
    const lock = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2, hostname: () => 'new-wifi' })
    await expect(lock.withLock(async () => true)).resolves.toBe(true)
    const fence = JSON.parse(await readFile(paths.processLockFile(), 'utf8'))
    expect(fence).toEqual(protocolFence(V3_FENCE_TOKEN, await identityId(root)))
    const again = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2, hostname: () => 'another-network' })
    await expect(again.withLock(async () => true)).resolves.toBe(true)
  })

  it('migrates an idle v2 fence when the current hostname still matches', async () => {
    const { root, paths } = await fixture()
    await writeV2Fence(root, 'same-host')
    const lock = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2, hostname: () => 'same-host' })
    await lock.initialize()
    const fence = JSON.parse(await readFile(paths.processLockFile(), 'utf8'))
    expect(fence.ownerToken).toBe(V3_FENCE_TOKEN)
    expect(fence.hostname).toBe(`${V3_FENCE_TOKEN}:${await identityId(root)}`)
  })

  it('does not migrate or reclaim leftover v2 owners after a hostname change', async () => {
    const { root, paths } = await fixture(100)
    await mkdir(join(root, '.lock', 'claims'), { recursive: true })
    await writeV2Fence(root, 'old-wifi')
    const leftover = `c_${hashHostname('old-wifi')}_1_${'ab'.repeat(16)}`
    const claim = join(root, '.lock', 'claims', leftover)
    await mkdir(claim)
    await writeFile(join(claim, 'ticket'), '1')
    const migrated = new ProcessLock(paths, { acquireTimeoutMs: 100, pollIntervalMs: 2, hostname: () => 'new-wifi' })
    await expect(migrated.initialize()).rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED', message: expect.stringContaining('host identity change') } })
    expect(JSON.parse(await readFile(paths.processLockFile(), 'utf8'))).toEqual(v2Fence('old-wifi'))
    expect(await readFile(join(claim, 'ticket'), 'utf8')).toBe('1')
    // A live local PID is not enough to reclaim a legacy record whose hostname no longer matches.
    const deadLegacy = `c_${hashHostname('old-wifi')}_1999999_${'cd'.repeat(16)}`
    expect(storageOwnerState(deadLegacy, {
      ownerHostId: hashHostname('new-wifi'),
      reclaimableHostIds: new Set([hashHostname('new-wifi')]),
    })).toBe('foreign')
  })

  it('lets a v3 process honor a live matching v2 fence without rewriting it', async () => {
    const { root, paths } = await fixture(200)
    await mkdir(join(root, '.lock', 'claims'), { recursive: true })
    await writeV2Fence(root, 'studio')
    const id = `c_${hashHostname('studio')}_${process.pid}_${'ef'.repeat(16)}`
    const holder = join(root, '.lock', 'claims', id)
    await mkdir(holder)
    await writeFile(join(holder, 'ticket'), '1')
    const lock = new ProcessLock(paths, { acquireTimeoutMs: 80, pollIntervalMs: 2, hostname: () => 'studio' })
    let entered = false
    await expect(lock.withLock(async () => { entered = true })).rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED' } })
    expect(entered).toBe(false)
    expect(JSON.parse(await readFile(paths.processLockFile(), 'utf8'))).toEqual(v2Fence('studio'))
    expect(lock.ownerHostId).toBe(hashHostname('studio'))
    await rm(holder, { recursive: true })
    await expect(lock.withLock(async () => true)).resolves.toBe(true)
    expect(JSON.parse(await readFile(paths.processLockFile(), 'utf8'))).toEqual(protocolFence(V3_FENCE_TOKEN, await identityId(root)))
  })

  it('recovers a missing identity file from a v3 fence and rejects a conflicting identity', async () => {
    const { root, paths } = await fixture()
    const lock = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2, hostname: () => 'alpha' })
    await lock.initialize()
    const hostId = await identityId(root)
    await rm(hostIdentityPath(join(root, '.lock')))
    const recovered = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2, hostname: () => 'beta' })
    await expect(recovered.withLock(async () => true)).resolves.toBe(true)
    expect(await identityId(root)).toBe(hostId)
    await writeFile(hostIdentityPath(join(root, '.lock')), JSON.stringify({ version: 1, id: '0'.repeat(64) }))
    const conflict = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2, hostname: () => 'gamma' })
    await expect(conflict.initialize()).rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED' } })
  })

  it('fails closed on a corrupt or conflicting host identity file', async () => {
    const { root, paths } = await fixture()
    await mkdir(join(root, '.lock'), { recursive: true })
    await writeFile(hostIdentityPath(join(root, '.lock')), '{not-json')
    await expect(new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2 }).initialize())
      .rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED', message: expect.stringContaining('corrupt') } })
    await writeFile(hostIdentityPath(join(root, '.lock')), JSON.stringify({ version: 1, id: '0'.repeat(64), osFingerprint: '1'.repeat(64) }))
    await expect(new ProcessLock(paths, {
      acquireTimeoutMs: 1000, pollIntervalMs: 2,
      osFingerprint: () => '2'.repeat(64),
    }).initialize()).rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED', message: expect.stringContaining('different machine') } })
  })

  it.each([1, 2])('accepts a peer migrating v2 during fence open %i', async openNumber => {
    const { root, paths, lock } = await fixture()
    await writeV2Fence(root, 'old-wifi')
    const peer = new ProcessLock(paths)
    let opens = 0
    interleave.beforeOpen = async path => {
      if (path !== paths.processLockFile() || ++opens !== openNumber) return
      interleave.beforeOpen = undefined
      await peer.initialize()
    }
    await lock.initialize()
    expect(opens).toBe(openNumber)
    expect(lock.ownerHostId).toBe(peer.ownerHostId)
    expect(JSON.parse(await readFile(paths.processLockFile(), 'utf8'))).toEqual(protocolFence(V3_FENCE_TOKEN, await identityId(root)))
  })

  it.each(['foreign', 'legacy', 'unstable', 'missing identity'])('rejects a %s replacement during migration', async kind => {
    const { root, paths, lock } = await fixture()
    await writeV2Fence(root, 'old-wifi')
    let opens = 0
    const replaceAt = kind === 'missing identity' ? 1 : 2
    interleave.beforeOpen = async path => {
      if (path !== paths.processLockFile()) return
      opens++
      if (opens !== replaceAt && !(kind === 'unstable' && opens === replaceAt + 1)) return
      const fence = kind === 'legacy' ? v2Fence('old-wifi')
        : protocolFence(V3_FENCE_TOKEN, kind === 'unstable' ? await identityId(root) : 'ab'.repeat(32))
      await writeFile(path + '.peer', JSON.stringify(fence))
      await rename(path + '.peer', path)
    }
    await expect(lock.initialize()).rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED' } })
    expect(opens).toBe(replaceAt + 1)
  })

  it('serializes two processes that race to create the host identity', async () => {
    const { root } = await fixture()
    await writeFile(join(root, 'counter'), '0')
    const peers = Array.from({ length: 2 }, () => worker(root, 'loop'))
    await Promise.all(peers.map(peer => peer.wait('ready')))
    peers.forEach(peer => peer.child.send('start'))
    await Promise.all(peers.map(peer => peer.wait('done')))
    expect(await Promise.all(peers.map(peer => peer.exited))).toEqual([0, 0])
    expect(await readFile(join(root, 'counter'), 'utf8')).toBe('16')
    const id = await identityId(root)
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    const fence = JSON.parse(await readFile(join(root, '.process.lock'), 'utf8'))
    expect(fence).toEqual(protocolFence(V3_FENCE_TOKEN, id))
  })

  it('enforces the OS fingerprint on an already-initialized v3 root across lock and use records', async () => {
    const { root, paths } = await fixture()
    const machineA = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2, osFingerprint: () => '1'.repeat(64) })
    await machineA.initialize()
    await mkdir(join(root, '.lock', 'users', `u_${machineA.ownerHostId}_1999999_${'aa'.repeat(16)}`), { recursive: true })
    const machineB = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2, osFingerprint: () => '2'.repeat(64) })
    await expect(machineB.initialize())
      .rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED', message: expect.stringContaining('different machine') } })
    await expect(listUseRecords(paths, { osFingerprint: () => '2'.repeat(64) }))
      .rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED', message: expect.stringContaining('different machine') } })
    await expect(listUseRecords(paths, { osFingerprint: () => '1'.repeat(64) }))
      .resolves.toEqual([expect.objectContaining({ kind: 'dead' })])
  })

  it('refuses to recreate a missing host identity from a v3 fence while lock or use records remain', async () => {
    const { root, paths } = await fixture()
    const lock = new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2 })
    await lock.initialize()
    const hostId = lock.ownerHostId
    const claimDir = join(root, '.lock', 'claims', `c_${hostId}_1999999_${'11'.repeat(16)}`)
    await mkdir(claimDir, { recursive: true })
    await rm(hostIdentityPath(join(root, '.lock')))
    await expect(new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2 }).initialize())
      .rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED', message: expect.stringContaining('missing while lock records are present') } })
    await expect(readFile(hostIdentityPath(join(root, '.lock')), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    await rm(claimDir, { recursive: true })
    const userDir = join(root, '.lock', 'users', `u_${hostId}_1999999_${'22'.repeat(16)}`)
    await mkdir(userDir, { recursive: true })
    await expect(listUseRecords(paths)).resolves.toEqual([expect.objectContaining({ kind: 'unknown' })])
    await expect(new ProcessLock(paths, { acquireTimeoutMs: 1000, pollIntervalMs: 2 }).initialize())
      .rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED', message: expect.stringContaining('missing while lock records are present') } })
    await expect(readFile(hostIdentityPath(join(root, '.lock')), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not create host-identity when rejecting a legacy v1 or mismatched-hostname v2 lock', async () => {
    const { root, paths } = await fixture(100)
    await writeFile(paths.processLockFile(), JSON.stringify({ pid: process.pid, ownerToken: 'legacy', createdAt: 1, hostname: 'old-box' }))
    await expect(new ProcessLock(paths, { acquireTimeoutMs: 100, pollIntervalMs: 2 }).initialize())
      .rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED' } })
    await expect(readFile(hostIdentityPath(join(root, '.lock')), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    await writeV2Fence(root, 'old-wifi')
    const claim = join(root, '.lock', 'claims', `c_${hashHostname('old-wifi')}_1_${'ab'.repeat(16)}`)
    await mkdir(claim, { recursive: true })
    await writeFile(join(claim, 'ticket'), '1')
    await expect(new ProcessLock(paths, { acquireTimeoutMs: 100, pollIntervalMs: 2, hostname: () => 'new-wifi' }).initialize())
      .rejects.toMatchObject({ failure: { code: 'STORAGE_LOCKED', message: expect.stringContaining('host identity change') } })
    await expect(readFile(hostIdentityPath(join(root, '.lock')), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('serializes two processes that race to migrate an idle v2 fence after a hostname change', async () => {
    const { root } = await fixture()
    await writeV2Fence(root, 'old-wifi')
    await writeFile(join(root, 'counter'), '0')
    const peers = Array.from({ length: 2 }, () => worker(root, 'loop', { DSH_PDF_MINERU_HOSTNAME: 'new-wifi' }))
    await Promise.all(peers.map(peer => peer.wait('ready')))
    peers.forEach(peer => peer.child.send('start'))
    await Promise.all(peers.map(peer => peer.wait('done')))
    expect(await Promise.all(peers.map(peer => peer.exited))).toEqual([0, 0])
    expect(await readFile(join(root, 'counter'), 'utf8')).toBe('16')
    const id = await identityId(root)
    expect(JSON.parse(await readFile(join(root, '.process.lock'), 'utf8'))).toEqual(protocolFence(V3_FENCE_TOKEN, id))
    expect(await readdir(join(root, '.lock', 'claims'))).toEqual([])
  })

})

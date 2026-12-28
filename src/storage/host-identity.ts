/**
 * Stable per-storage-root host identity. `os.hostname()` is network-dependent
 * (macOS DHCP/PTR can change it when switching Wi-Fi) and must not be the
 * sole persisted host key. The identity file is created atomically (wx) in
 * the coordination directory and is optionally checked against a hashed OS
 * machine identifier when one can be read.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, parse, resolve } from 'node:path'
import { hostname as osHostname } from 'node:os'
import { MinerUError, failure } from '../domain/errors.js'

const execFileAsync = promisify(execFile)
export const HOST_IDENTITY_VERSION = 1 as const
export const V2_FENCE_TOKEN = 'mineru-lock-protocol-v2'
export const V3_FENCE_TOKEN = 'mineru-lock-protocol-v3'
export const PROTOCOL_PID = 1
export const PROTOCOL_CREATED_AT = 0
const ID = /^[0-9a-f]{64}$/
const FENCE_HOST = /^(mineru-lock-protocol-v[23]):([0-9a-f]{64})$/

export interface ProcessLockPayload {
  readonly pid: number
  readonly ownerToken: string
  readonly createdAt: number
  readonly hostname: string
}

export interface HostIdentity {
  readonly version: typeof HOST_IDENTITY_VERSION
  readonly id: string
  readonly osFingerprint?: string
}

export interface StorageHostContext {
  /** Host key written into new claim and use-record directory names. */
  readonly ownerHostId: string
  /** Host keys for which a local ESRCH result may reclaim the owner. */
  readonly reclaimableHostIds: ReadonlySet<string>
}

export interface HostIdentityOptions {
  readonly hostname?: () => string
  readonly osFingerprint?: () => Promise<string | undefined> | string | undefined
}

export interface ReadCoordinationMessages {
  readonly invalid?: string
  readonly changed?: string
  readonly oversized?: string
  readonly unreadable?: string
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}
function locked(message: string): MinerUError {
  return new MinerUError(failure('STORAGE_LOCKED', message))
}

export function protocolFence(token: typeof V2_FENCE_TOKEN | typeof V3_FENCE_TOKEN, hostId: string): ProcessLockPayload {
  return Object.freeze({
    pid: PROTOCOL_PID,
    ownerToken: token,
    createdAt: PROTOCOL_CREATED_AT,
    hostname: `${token}:${hostId}`,
  })
}

export function isProtocolFence(
  record: Partial<ProcessLockPayload> | undefined,
  token: string,
  hostId?: string,
): record is ProcessLockPayload {
  if (record === undefined || record === null || typeof record !== 'object') return false
  if (record.pid !== PROTOCOL_PID || record.ownerToken !== token || record.createdAt !== PROTOCOL_CREATED_AT) return false
  if (typeof record.hostname !== 'string') return false
  const match = FENCE_HOST.exec(record.hostname)
  return match !== null && match[1] === token && (hostId === undefined || match[2] === hostId)
}

export function fenceHostId(record: ProcessLockPayload): string {
  const match = FENCE_HOST.exec(record.hostname)
  if (match === null) throw locked('Storage protocol fence has an invalid host identity')
  return match[2]!
}

/** No symlink is accepted in the configured root or coordination ancestry. */
export async function ensureCoordinationDirectory(path: string): Promise<void> {
  const absolute = resolve(path)
  const root = parse(absolute).root
  const parts: string[] = []
  for (let current = absolute; current !== root; current = dirname(current)) parts.push(current)
  for (const current of [root, ...parts.reverse()]) {
    if (current !== root) {
      try { await mkdir(current, { mode: 0o700 }) }
      catch (error) { if (errno(error) !== 'EEXIST') throw locked('Storage coordination directory could not be created') }
    }
    const details = await lstat(current)
    if (!details.isDirectory() || details.isSymbolicLink()) {
      throw locked('Storage coordination paths must be real directories, not symlinks')
    }
  }
}

class ReplacedCoordinationFile extends MinerUError {}

export async function readCoordinationFile(
  path: string,
  maxBytes: number,
  messages: ReadCoordinationMessages = {},
): Promise<string | undefined> {
  let handle
  try {
    const before = await lstat(path)
    if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes) {
      throw locked(messages.invalid ?? 'Invalid storage coordination record')
    }
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const current = await handle.stat()
    const changed = messages.changed ?? 'Storage coordination record changed while opening'
    if (!current.isFile() || current.size > maxBytes) throw locked(changed)
    if (before.ino !== current.ino || before.dev !== current.dev) {
      throw new ReplacedCoordinationFile(failure('STORAGE_LOCKED', changed))
    }
    const buffer = Buffer.alloc(maxBytes + 1)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    if (total > maxBytes) throw locked(messages.oversized ?? 'Storage coordination record exceeds its size limit')
    return buffer.subarray(0, total).toString('utf8')
  } catch (error) {
    if (errno(error) === 'ENOENT') return undefined
    if (error instanceof MinerUError) throw error
    throw locked(messages.unreadable ?? 'Storage coordination record cannot be safely read')
  } finally { await handle?.close() }
}

/**
 * A peer can atomically rename its v3 fence between lstat and open. Discard
 * that handle and allow one fresh, fully checked read only for the fence.
 * Migration publishes the host identity first. Never recover a missing
 * identity from a replacement or accept a second change during the retry.
 */
export async function readProtocolFence(path: string): Promise<string | undefined> {
  try { return await readCoordinationFile(path, 1024) }
  catch (error) {
    if (!(error instanceof ReplacedCoordinationFile)) throw error
    const raw = await readCoordinationFile(path, 1024)
    if (raw === undefined) throw error
    let record: Partial<ProcessLockPayload>
    try { record = JSON.parse(raw) } catch { throw error }
    if (!isProtocolFence(record, V3_FENCE_TOKEN)) throw error
    const identity = await readHostIdentity(hostIdentityPath(join(dirname(path), '.lock')))
    if (identity?.id !== fenceHostId(record)) throw error
    return raw
  }
}

export function currentHostname(options?: HostIdentityOptions): string {
  const override = options?.hostname?.() ?? process.env.DSH_PDF_MINERU_HOSTNAME?.trim()
  return (override && override !== '' ? override : osHostname())
}

export function hashHostname(name: string): string {
  return createHash('sha256').update(name.toLowerCase()).digest('hex')
}

export function currentHostnameHash(options?: HostIdentityOptions): string {
  return hashHostname(currentHostname(options))
}

export function hostIdentityPath(lockDir: string): string {
  return join(lockDir, 'host-identity')
}

let cachedOsMachineFingerprint: Promise<string | undefined> | undefined

async function execFirstAvailable(
  candidates: readonly string[],
  args: readonly string[],
): Promise<string | undefined> {
  for (const command of candidates) {
    try {
      const { stdout } = await execFileAsync(command, [...args], {
        timeout: 2000, encoding: 'utf8', windowsHide: true,
      })
      return stdout
    } catch { /* try the next executable candidate */ }
  }
  return undefined
}

async function computeOsMachineFingerprint(): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') {
      for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          const value = (await readFile(path, 'utf8')).trim().toLowerCase()
          if (/^[0-9a-f]{32}$/.test(value)) return createHash('sha256').update(value).digest('hex')
        } catch { /* try the next source */ }
      }
    } else if (process.platform === 'darwin') {
      const stdout = await execFirstAvailable(
        ['/usr/sbin/ioreg', 'ioreg'],
        ['-rd1', '-c', 'IOPlatformExpertDevice'],
      )
      if (stdout !== undefined) {
        const match = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/.exec(stdout)
        if (match?.[1] !== undefined) return createHash('sha256').update(match[1].toLowerCase()).digest('hex')
      }
    } else if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
      const stdout = await execFirstAvailable(
        [join(systemRoot, 'System32', 'reg.exe'), 'reg'],
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      )
      if (stdout !== undefined) {
        const match = /MachineGuid\s+REG_SZ\s+([0-9A-Fa-f-]{36})/i.exec(stdout)
        if (match?.[1] !== undefined) return createHash('sha256').update(match[1].toLowerCase()).digest('hex')
      }
    }
  } catch { /* fingerprint is optional */ }
  return undefined
}

export async function readOsMachineFingerprint(): Promise<string | undefined> {
  cachedOsMachineFingerprint ??= computeOsMachineFingerprint()
  return await cachedOsMachineFingerprint
}

export function parseHostIdentity(raw: string): HostIdentity | undefined {
  let value: unknown
  try { value = JSON.parse(raw) } catch { return undefined }
  if (value === null || typeof value !== 'object') return undefined
  const record = value as { version?: unknown; id?: unknown; osFingerprint?: unknown }
  if (record.version !== HOST_IDENTITY_VERSION || typeof record.id !== 'string' || !ID.test(record.id)) return undefined
  if (record.osFingerprint !== undefined && (typeof record.osFingerprint !== 'string' || !ID.test(record.osFingerprint))) {
    return undefined
  }
  return {
    version: HOST_IDENTITY_VERSION, id: record.id,
    ...(record.osFingerprint === undefined ? {} : { osFingerprint: record.osFingerprint }),
  }
}

export async function readHostIdentity(path: string): Promise<HostIdentity | undefined> {
  try {
    const dirDetails = await lstat(dirname(path))
    if (!dirDetails.isDirectory() || dirDetails.isSymbolicLink()) {
      throw locked('Storage coordination paths must be real directories, not symlinks')
    }
  } catch (error) {
    if (errno(error) === 'ENOENT') return undefined
    if (error instanceof MinerUError) throw error
    throw locked('Storage host identity file cannot be safely read')
  }
  const raw = await readCoordinationFile(path, 1024, {
    invalid: 'Invalid storage host identity file',
    changed: 'Storage host identity file changed while opening',
    oversized: 'Invalid storage host identity file',
    unreadable: 'Storage host identity file cannot be safely read',
  })
  if (raw === undefined) return undefined
  const parsed = parseHostIdentity(raw)
  if (parsed === undefined) throw locked('Storage host identity file is corrupt; stop all MinerU processes before manual recovery')
  return parsed
}

async function resolveOsFingerprint(options?: HostIdentityOptions): Promise<string | undefined> {
  if (options?.osFingerprint === undefined) return await readOsMachineFingerprint()
  return await options.osFingerprint()
}

function assertSameMachine(identity: HostIdentity, fingerprint: string | undefined): void {
  if (identity.osFingerprint !== undefined && fingerprint !== undefined && identity.osFingerprint !== fingerprint) {
    throw locked('Storage host identity was created on a different machine; stop all MinerU processes before a coordinated recovery')
  }
}

export async function verifyExistingHostIdentity(
  path: string,
  options?: HostIdentityOptions,
): Promise<HostIdentity | undefined> {
  const existing = await readHostIdentity(path)
  if (existing === undefined) return undefined
  if (existing.osFingerprint !== undefined) {
    assertSameMachine(existing, await resolveOsFingerprint(options))
  }
  return existing
}

async function publishHostIdentity(
  path: string,
  identity: HostIdentity,
  fingerprint: string | undefined,
): Promise<HostIdentity> {
  await ensureCoordinationDirectory(dirname(path))
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(identity), { flag: 'wx', mode: 0o600 })
    try { await link(temporary, path) }
    catch (error) {
      if (errno(error) !== 'EEXIST') throw locked('Storage host identity requires local filesystem hard-link support')
    }
  } finally { await rm(temporary, { force: true }) }
  const published = await readHostIdentity(path)
  if (published === undefined) throw locked('Storage host identity could not be published')
  assertSameMachine(published, fingerprint)
  return published
}

export async function loadOrCreateHostIdentity(path: string, options?: HostIdentityOptions): Promise<HostIdentity> {
  const existing = await readHostIdentity(path)
  const fingerprint = await resolveOsFingerprint(options)
  if (existing !== undefined) {
    assertSameMachine(existing, fingerprint)
    return existing
  }
  return await publishHostIdentity(path, {
    version: HOST_IDENTITY_VERSION,
    id: randomBytes(32).toString('hex'),
    ...(fingerprint === undefined ? {} : { osFingerprint: fingerprint }),
  }, fingerprint)
}

export async function recoverHostIdentityFromId(
  path: string,
  id: string,
  options?: HostIdentityOptions,
  allowCreate = true,
): Promise<HostIdentity> {
  if (!ID.test(id)) throw locked('Storage protocol fence has an invalid host identity')
  const existing = await readHostIdentity(path)
  const fingerprint = existing === undefined || existing.osFingerprint !== undefined
    ? await resolveOsFingerprint(options)
    : undefined
  if (existing !== undefined) {
    assertSameMachine(existing, fingerprint)
    if (existing.id !== id) throw locked('Storage host identity does not match the protocol fence')
    return existing
  }
  if (!allowCreate) {
    throw locked('Storage host identity file is missing while lock records are present; stop all MinerU processes before manual recovery')
  }
  const published = await publishHostIdentity(path, {
    version: HOST_IDENTITY_VERSION, id,
    ...(fingerprint === undefined ? {} : { osFingerprint: fingerprint }),
  }, fingerprint)
  if (published.id !== id) {
    throw locked('Storage host identity does not match the protocol fence')
  }
  return published
}

export async function hostContextForRoot(root: string, options?: HostIdentityOptions): Promise<StorageHostContext> {
  const hostnameHash = currentHostnameHash(options)
  try {
    const rootDetails = await lstat(root)
    if (!rootDetails.isDirectory() || rootDetails.isSymbolicLink()) {
      throw locked('Storage coordination paths must be real directories, not symlinks')
    }
  } catch (error) {
    if (errno(error) === 'ENOENT') {
      return { ownerHostId: hostnameHash, reclaimableHostIds: new Set() }
    }
    if (error instanceof MinerUError) throw error
    throw locked('Storage coordination paths cannot be safely read')
  }
  const fenceRaw = await readProtocolFence(join(root, '.process.lock'))
  const identity = await verifyExistingHostIdentity(hostIdentityPath(join(root, '.lock')), options)
  if (fenceRaw !== undefined) {
    let value: unknown
    try { value = JSON.parse(fenceRaw) } catch { value = undefined }
    const record = value as Partial<ProcessLockPayload> | undefined
    if (isProtocolFence(record, V3_FENCE_TOKEN)) {
      const fenceId = fenceHostId(record)
      if (identity !== undefined && identity.id !== fenceId) {
        throw locked('Storage host identity does not match the protocol fence')
      }
      if (identity === undefined) {
        return { ownerHostId: fenceId, reclaimableHostIds: new Set() }
      }
      return { ownerHostId: identity.id, reclaimableHostIds: new Set([identity.id]) }
    }
    if (isProtocolFence(record, V2_FENCE_TOKEN)) {
      const legacyHostId = fenceHostId(record)
      if (legacyHostId === hostnameHash) {
        return { ownerHostId: legacyHostId, reclaimableHostIds: new Set([legacyHostId]) }
      }
      return { ownerHostId: hostnameHash, reclaimableHostIds: new Set() }
    }
    throw locked('Legacy or foreign storage lock: stop all MinerU processes before a coordinated upgrade and manual lock recovery; never remove a live lock')
  }
  if (identity !== undefined) {
    return { ownerHostId: identity.id, reclaimableHostIds: new Set([identity.id]) }
  }
  return { ownerHostId: hostnameHash, reclaimableHostIds: new Set() }
}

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
import { link, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { hostname as osHostname } from 'node:os'
import { MinerUError, failure } from '../domain/errors.js'

const execFileAsync = promisify(execFile)
export const HOST_IDENTITY_VERSION = 1 as const
export const V2_FENCE_TOKEN = 'mineru-lock-protocol-v2'
export const V3_FENCE_TOKEN = 'mineru-lock-protocol-v3'
const ID = /^[0-9a-f]{64}$/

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

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}
function locked(message: string): MinerUError {
  return new MinerUError(failure('STORAGE_LOCKED', message))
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

export async function readOsMachineFingerprint(): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') {
      for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          const value = (await readFile(path, 'utf8')).trim().toLowerCase()
          if (/^[0-9a-f]{32}$/.test(value)) return createHash('sha256').update(value).digest('hex')
        } catch { /* try the next source */ }
      }
    } else if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        timeout: 2000, encoding: 'utf8', windowsHide: true,
      })
      const match = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/.exec(stdout)
      if (match?.[1] !== undefined) return createHash('sha256').update(match[1].toLowerCase()).digest('hex')
    } else if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { timeout: 2000, encoding: 'utf8', windowsHide: true },
      )
      const match = /MachineGuid\s+REG_SZ\s+([0-9A-Fa-f-]{36})/i.exec(stdout)
      if (match?.[1] !== undefined) return createHash('sha256').update(match[1].toLowerCase()).digest('hex')
    }
  } catch { /* fingerprint is optional */ }
  return undefined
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
  let raw: string
  try {
    const details = await lstat(path)
    if (!details.isFile() || details.isSymbolicLink() || details.size > 1024) throw locked('Invalid storage host identity file')
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (errno(error) === 'ENOENT') return undefined
    if (error instanceof MinerUError) throw error
    throw locked('Storage host identity file cannot be safely read')
  }
  const parsed = parseHostIdentity(raw)
  if (parsed === undefined) throw locked('Storage host identity file is corrupt; stop all MinerU processes before manual recovery')
  return parsed
}

async function resolveOsFingerprint(options?: HostIdentityOptions): Promise<string | undefined> {
  if (options?.osFingerprint === undefined) return await readOsMachineFingerprint()
  return await options.osFingerprint()
}

export async function loadOrCreateHostIdentity(path: string, options?: HostIdentityOptions): Promise<HostIdentity> {
  const existing = await readHostIdentity(path)
  const fingerprint = await resolveOsFingerprint(options)
  if (existing !== undefined) {
    if (existing.osFingerprint !== undefined && fingerprint !== undefined && existing.osFingerprint !== fingerprint) {
      throw locked('Storage host identity was created on a different machine; stop all MinerU processes before a coordinated recovery')
    }
    return existing
  }
  const identity: HostIdentity = {
    version: HOST_IDENTITY_VERSION,
    id: randomBytes(32).toString('hex'),
    ...(fingerprint === undefined ? {} : { osFingerprint: fingerprint }),
  }
  await mkdir(dirname(path), { mode: 0o700, recursive: true })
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
  if (published.osFingerprint !== undefined && fingerprint !== undefined && published.osFingerprint !== fingerprint) {
    throw locked('Storage host identity was created on a different machine; stop all MinerU processes before a coordinated recovery')
  }
  return published
}

export async function recoverHostIdentityFromId(path: string, id: string, options?: HostIdentityOptions): Promise<HostIdentity> {
  if (!ID.test(id)) throw locked('Storage protocol fence has an invalid host identity')
  const existing = await readHostIdentity(path)
  if (existing !== undefined) {
    if (existing.id !== id) throw locked('Storage host identity does not match the protocol fence')
    return existing
  }
  const fingerprint = await resolveOsFingerprint(options)
  const identity: HostIdentity = {
    version: HOST_IDENTITY_VERSION, id,
    ...(fingerprint === undefined ? {} : { osFingerprint: fingerprint }),
  }
  await mkdir(dirname(path), { mode: 0o700, recursive: true })
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(identity), { flag: 'wx', mode: 0o600 })
    try { await link(temporary, path) }
    catch (error) {
      if (errno(error) !== 'EEXIST') throw locked('Storage host identity requires local filesystem hard-link support')
    }
  } finally { await rm(temporary, { force: true }) }
  const published = await readHostIdentity(path)
  if (published === undefined || published.id !== id) {
    throw locked('Storage host identity does not match the protocol fence')
  }
  return published
}

export async function hostContextForRoot(root: string, options?: HostIdentityOptions): Promise<StorageHostContext> {
  const hostnameHash = currentHostnameHash(options)
  const identity = await readHostIdentity(hostIdentityPath(join(root, '.lock')))
  const reclaimableHostIds = new Set<string>([hostnameHash])
  if (identity !== undefined) reclaimableHostIds.add(identity.id)
  return { ownerHostId: identity?.id ?? hostnameHash, reclaimableHostIds }
}

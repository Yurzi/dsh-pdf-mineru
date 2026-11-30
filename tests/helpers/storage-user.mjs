import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'

const root = process.argv[2]
if (!root) throw new Error('storage root required')
let host
try {
  const identity = JSON.parse(await readFile(join(root, '.lock', 'host-identity'), 'utf8'))
  if (typeof identity?.id === 'string' && /^[0-9a-f]{64}$/.test(identity.id)) host = identity.id
} catch { /* fall back to the legacy hostname hash */ }
host ??= createHash('sha256').update(hostname().toLowerCase()).digest('hex')
const ownerId = `u_${host}_${process.pid}_${randomUUID().replaceAll('-', '')}`
const ownerDir = join(root, '.lock', 'users', ownerId)
await mkdir(ownerDir, { mode: 0o700 })
process.stdout.write(ownerId + '\n')
const cleanup = async () => { await rm(ownerDir, { recursive: true, force: true }); process.exit(0) }
process.on('SIGTERM', () => { void cleanup() })
setInterval(() => undefined, 1000)

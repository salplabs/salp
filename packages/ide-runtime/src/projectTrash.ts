import { mapConcurrent } from '@salplabs/task-queue'

import type { ProjectFileSystem } from './contracts'
import { normalizeProjectPath, parentProjectPath, entryName } from './paths'
import { isProjectInternalPath, PROJECT_INTERNAL_DIR, PROJECT_TRASH_DIR } from './projectLayout'

export type ProjectTrashEntry = {
  version: 1
  id: string
  path: string
  kind: 'file' | 'directory'
  deletedAt: string
  state: 'copying' | 'retained' | 'deleted'
  companions: string[]
  digest?: string
}
type Options = { isCurrent?: () => boolean; scope?: object }
type RestoreOptions = Options & {
  to?: string
  companionMoves?: readonly (readonly [string, string])[]
  checkDestination?: (path: string) => void
  /** Publish the verified destination before releasing the retained copy. */
  publish?: (path: string) => void | Promise<void>
}
type Snapshot = { directories: string[]; files: Map<string, Uint8Array> }
const queues = new WeakMap<object, Promise<unknown>>()
const restoring = new WeakMap<object, Set<string>>()

function current(options: Options) {
  if (options.isCurrent && !options.isCurrent())
    throw new Error('Project trash operation is stale or cancelled.')
}
function sourcePath(path: string): string {
  if (/^(?:[\\/]|[a-z]:)/i.test(path) || path.includes('\0'))
    throw new Error('Trash paths must be project-relative.')
  const normalized = normalizeProjectPath(path)
  const folded = normalized.toLowerCase()
  // `salp` holds the internal folder, so trashing it would move Trash into itself.
  if (!normalized || isProjectInternalPath(folded) || PROJECT_INTERNAL_DIR.startsWith(`${folded}/`))
    throw new Error('The project root and internal metadata cannot be moved to Trash.')
  return normalized
}
function recordPath(id: string) {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(id)) throw new Error('Invalid project Trash item ID.')
  return `${PROJECT_TRASH_DIR}/${id}`
}
async function serial<T>(
  fs: ProjectFileSystem,
  options: Options,
  work: () => Promise<T>
): Promise<T> {
  const key = options.scope ?? fs
  const result = (queues.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => {
      current(options)
      return work()
    })
  queues.set(key, result)
  try {
    return await result
  } finally {
    if (queues.get(key) === result) queues.delete(key)
  }
}
async function kindOf(fs: ProjectFileSystem, path: string) {
  const entry = (await fs.list(parentProjectPath(path))).find(
    entry => entry.name === entryName(path)
  )
  if (!entry) throw new Error(`Path does not exist: ${path}`)
  return entry.kind
}
const TRASH_IO_CONCURRENCY = 16

async function snapshot(
  fs: ProjectFileSystem,
  path: string,
  kind: 'file' | 'directory',
  options: Options
): Promise<Snapshot> {
  const result: Snapshot = { directories: [], files: new Map() }
  let total = 0
  let entriesSeen = 1
  current(options)
  if (kind === 'file') {
    const source = await fs.readBytes(path)
    current(options)
    total += source.byteLength
    if (total > 256 * 1024 * 1024) throw new Error('Trash item exceeds 256 MiB; source was kept.')
    result.files.set('', source.slice())
    return result
  }

  let pendingDirs: Array<{ path: string; relative: string }> = [{ path, relative: '' }]
  const filesToRead: Array<{ path: string; relative: string }> = []
  while (pendingDirs.length > 0) {
    current(options)
    const level = await mapConcurrent(pendingDirs, TRASH_IO_CONCURRENCY, async dir => {
      current(options)
      const entries = await fs.list(dir.path)
      current(options)
      if (entriesSeen + entries.length > 50_000)
        throw new Error('Trash item exceeds 50,000 entries.')
      entriesSeen += entries.length
      for (const entry of entries) {
        if (!entry.name || entry.name === '.' || entry.name === '..' || /[\\/]/.test(entry.name))
          throw new Error('Invalid filesystem child in Trash item.')
      }
      return { dir, entries }
    })
    const nextDirs: Array<{ path: string; relative: string }> = []
    for (const { dir, entries } of level) {
      result.directories.push(dir.relative)
      for (const entry of entries) {
        const childPath = `${dir.path}/${entry.name}`
        const childRelative = dir.relative ? `${dir.relative}/${entry.name}` : entry.name
        if (entry.kind === 'file') filesToRead.push({ path: childPath, relative: childRelative })
        else nextDirs.push({ path: childPath, relative: childRelative })
      }
    }
    pendingDirs = nextDirs
  }

  await mapConcurrent(filesToRead, TRASH_IO_CONCURRENCY, async file => {
    current(options)
    const source = await fs.readBytes(file.path)
    current(options)
    total += source.byteLength
    if (total > 256 * 1024 * 1024) throw new Error('Trash item exceeds 256 MiB; source was kept.')
    result.files.set(file.relative, source.slice())
  })
  return result
}
function equal(a: Snapshot, b: Snapshot): boolean {
  if (a.directories.length !== b.directories.length || a.files.size !== b.files.size) return false
  const first = [...a.directories].sort(),
    second = [...b.directories].sort()
  if (first.some((path, index) => path !== second[index])) return false
  for (const [path, bytes] of a.files) {
    const other = b.files.get(path)
    if (
      !other ||
      bytes.length !== other.length ||
      bytes.some((byte, index) => byte !== other[index])
    )
      return false
  }
  return true
}
async function digestSnapshot(value: Snapshot): Promise<string> {
  const digest = async (bytes: Uint8Array) =>
    [...new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes).buffer))]
      .map(byte => byte.toString(16).padStart(2, '0'))
      .join('')
  const sortedFiles = [...value.files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const files = await Promise.all(
    sortedFiles.map(async ([path, bytes]): Promise<[string, string]> => [path, await digest(bytes)])
  )
  return digest(
    new TextEncoder().encode(JSON.stringify({ directories: [...value.directories].sort(), files }))
  )
}
async function writeSnapshot(
  fs: ProjectFileSystem,
  path: string,
  value: Snapshot,
  options: Options
) {
  // Snapshots list directories level by level, so each level's parents already exist.
  const depth = (directory: string) => (directory ? directory.split('/').length : 0)
  const { directories } = value
  for (let start = 0, end = 0; start < directories.length; start = end) {
    while (end < directories.length && depth(directories[end]!) === depth(directories[start]!))
      end++
    await mapConcurrent(directories.slice(start, end), TRASH_IO_CONCURRENCY, async directory => {
      current(options)
      const target = directory ? `${path}/${directory}` : path
      if (await fs.exists(target))
        throw new Error(`Copy destination appeared during the operation: ${target}`)
      current(options)
      await fs.createDirectory(target)
    })
  }
  const parent = parentProjectPath(path)
  if (!directories.length && parent) await fs.createDirectory(parent)
  await mapConcurrent([...value.files], TRASH_IO_CONCURRENCY, async ([relative, bytes]) => {
    current(options)
    const target = relative ? `${path}/${relative}` : path
    if (await fs.exists(target))
      throw new Error(`Copy destination appeared during the operation: ${target}`)
    current(options)
    await fs.writeBytes(target, bytes)
  })
}
async function readEntry(fs: ProjectFileSystem, id: string): Promise<ProjectTrashEntry> {
  const text = await fs.readText(`${recordPath(id)}/entry.json`)
  if (text.length > 16_384) throw new Error('Trash metadata is too large.')
  const value = JSON.parse(text) as Partial<ProjectTrashEntry>
  if (
    value.version !== 1 ||
    value.id !== id ||
    !Array.isArray(value.companions) ||
    value.companions.some(child => typeof child !== 'string' || child === id) ||
    typeof value.path !== 'string' ||
    !['file', 'directory'].includes(value.kind ?? '') ||
    !['copying', 'retained', 'deleted'].includes(value.state ?? '') ||
    typeof value.deletedAt !== 'string'
  )
    throw new Error('Unsupported or malformed Trash metadata.')
  if (
    value.state !== 'copying' &&
    (typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest))
  )
    throw new Error('Trash verification metadata is missing or malformed.')
  for (const child of value.companions) recordPath(child)
  sourcePath(value.path)
  // The verified entry is never rewritten after source removal. A separate
  // marker records the outcome without risking the only recovery metadata.
  if (value.state === 'retained' && (await fs.exists(`${recordPath(id)}/deleted`)))
    value.state = 'deleted'
  return value as ProjectTrashEntry
}

/** Retain and verify saved bytes before any removal; never fall back to permanent deletion. */
export function trashProjectPath(
  fs: ProjectFileSystem,
  path: string,
  options: Options & { companions?: string[] } = {}
): Promise<ProjectTrashEntry> {
  return serial(fs, options, async () => {
    path = sourcePath(path)
    const kind = await kindOf(fs, path)
    const original = await snapshot(fs, path, kind, options)
    current(options)
    const id = crypto.randomUUID(),
      root = recordPath(id),
      payload = `${root}/payload`
    const entry: ProjectTrashEntry = {
      version: 1,
      id,
      path,
      kind,
      deletedAt: new Date().toISOString(),
      companions: [],
      state: 'copying'
    }
    await fs.createDirectory(root)
    await fs.writeText(`${root}/entry.json`, JSON.stringify(entry))
    await writeSnapshot(fs, payload, original, options)
    const [retained, verifiedSource, digest] = await Promise.all([
      snapshot(fs, payload, kind, options),
      snapshot(fs, path, kind, options),
      digestSnapshot(original)
    ])
    if (!equal(original, retained))
      throw new Error('Retained bytes could not be verified; source was kept.')
    if (!equal(original, verifiedSource))
      throw new Error('Source changed while retaining it; source was kept.')
    current(options)
    entry.companions = options.companions ?? []
    entry.digest = digest
    entry.state = 'retained'
    await fs.writeText(`${root}/entry.json`, JSON.stringify(entry))
    if (!equal(original, await snapshot(fs, path, kind, options)))
      throw new Error('Source changed before removal; retained copy and current source were kept.')
    current(options)
    await fs.remove(path)
    // Once removal settles, do not rewrite the verified metadata: a failed or
    // interrupted write could otherwise destroy the only way to restore it.
    // An absent marker conservatively reports that removal was not confirmed.
    try {
      await fs.writeText(`${root}/deleted`, '')
      entry.state = 'deleted'
    } catch {
      // The source is already gone and the retained entry remains restorable.
    }
    return entry
  })
}

export async function listProjectTrash(
  fs: ProjectFileSystem,
  options: Options = {}
): Promise<{ entries: ProjectTrashEntry[]; problems: string[] }> {
  current(options)
  if (!(await fs.exists(PROJECT_TRASH_DIR))) return { entries: [], problems: [] }
  const listed = await fs.list(PROJECT_TRASH_DIR)
  current(options)
  const problems: string[] = []
  const read = await mapConcurrent(listed, TRASH_IO_CONCURRENCY, async ({ name }) => {
    current(options)
    try {
      return await readEntry(fs, name)
    } catch (error) {
      problems.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  })
  current(options)
  const records = read.filter(entry => entry !== null)
  const hidden = new Set(records.flatMap(entry => entry.companions))
  const entries = records.filter(entry => !hidden.has(entry.id))
  entries.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
  return { entries, problems: problems.sort() }
}

/** Reserve the whole item while each destination is written and published. */
export async function restoreProjectTrash(
  fs: ProjectFileSystem,
  id: string,
  options: RestoreOptions = {}
): Promise<string> {
  const scope = options.scope ?? fs
  const reservations = restoring.get(scope) ?? new Set<string>()
  restoring.set(scope, reservations)
  const entry = await serial(fs, options, async () => {
    const entry = await readEntry(fs, id)
    const ids = [id, ...entry.companions]
    if (ids.some(key => reservations.has(key)))
      throw new Error('This Trash item is already being restored.')
    for (const key of ids) reservations.add(key)
    return entry
  })
  try {
    const path = sourcePath(options.to ?? entry.path)
    await restoreEntry(fs, entry, path, options)
    // Once the owner is gone, any companion left behind appears on its own in Trash.
    const failures: string[] = []
    for (const child of entry.companions) {
      current(options)
      try {
        if (!(await fs.exists(recordPath(child)))) continue
        const companion = await readEntry(fs, child)
        const target =
          path === entry.path
            ? companion.path
            : options.companionMoves?.find(([from]) => from === companion.path)?.[1]
        if (!target) throw new Error(`No restore destination for ${companion.path}.`)
        await restoreEntry(fs, companion, sourcePath(target), options)
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
    }
    if (failures.length)
      throw new Error(`Restored ${path}. Check the remaining files in Trash. ${failures.join(' ')}`)
    return path
  } finally {
    reservations.delete(id)
    for (const child of entry.companions) reservations.delete(child)
  }
}

async function restoreEntry(
  fs: ProjectFileSystem,
  entry: ProjectTrashEntry,
  path: string,
  options: RestoreOptions
) {
  const { id, kind } = entry
  let writing = false
  let restored = false
  try {
    const value = await serial(fs, options, async () => {
      if (entry.state === 'copying')
        throw new Error('This retained copy is incomplete; the deletion was not admitted.')
      options.checkDestination?.(path)
      if (await fs.exists(path)) throw new Error(`Restore destination is occupied: ${path}`)
      const payload = `${recordPath(id)}/payload`
      const value = await snapshot(fs, payload, entry.kind, options)
      if ((await digestSnapshot(value)) !== entry.digest)
        throw new Error('Retained contents failed verification; Trash item was kept.')
      current(options)
      writing = true
      await writeSnapshot(fs, path, value, options)
      if (!equal(value, await snapshot(fs, path, entry.kind, options)))
        throw new Error('Restored content could not be verified.')
      return value
    })
    // Do not hold the filesystem queue while awaiting the workspace storage
    // queue: a concurrent deletion may own storage while waiting to retain bytes.
    // The entry reservation keeps its recovery copy unavailable to other writers.
    current(options)
    await options.publish?.(path)
    current(options)
    await serial(fs, options, async () => {
      if (!equal(value, await snapshot(fs, path, kind, options)))
        throw new Error('Restored content changed during workspace publication.')
      current(options)
      restored = true
      await fs.remove(recordPath(id))
    })
  } catch (error) {
    if (restored)
      throw new Error(
        `Restored contents were verified and published at ${path}, but Trash cleanup failed; refresh Trash to inspect remaining retention: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    if (!writing) throw error
    // Never remove a partial target: it could now contain a newer external edit.
    throw new Error(
      `Restore failed; the Trash copy is retained and partial contents may remain at ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
}

async function purgeEntry(fs: ProjectFileSystem, entry: ProjectTrashEntry, options: Options) {
  current(options)
  const reserved = restoring.get(options.scope ?? fs)
  if ([entry.id, ...entry.companions].some(id => reserved?.has(id)))
    throw new Error('This Trash item is being restored; its recovery copy cannot be purged yet.')
  for (const child of entry.companions) {
    if (await fs.exists(recordPath(child))) {
      current(options)
      await fs.remove(recordPath(child))
    }
  }
  current(options)
  await fs.remove(recordPath(entry.id))
}

export function purgeProjectTrash(
  fs: ProjectFileSystem,
  id: string,
  options: Options = {}
): Promise<void> {
  return serial(fs, options, async () => purgeEntry(fs, await readEntry(fs, id), options))
}

const DAY_MS = 86_400_000

/** Purge entries retained for at least `days` days. Entries with unreadable metadata are left for the Trash list to report. */
export async function purgeExpiredProjectTrash(
  fs: ProjectFileSystem,
  days: number,
  options: Options & { now?: number } = {}
): Promise<number> {
  if (!Number.isFinite(days) || days < 1) return 0
  const cutoff = (options.now ?? Date.now()) - days * DAY_MS
  const { entries } = await listProjectTrash(fs, options)
  const expired = entries.filter(entry => {
    const deletedAt = Date.parse(entry.deletedAt)
    return Number.isFinite(deletedAt) && deletedAt <= cutoff
  })
  if (expired.length === 0) return 0
  return serial(fs, options, async () => {
    let purged = 0
    await mapConcurrent(expired, TRASH_IO_CONCURRENCY, async entry => {
      current(options)
      try {
        await purgeEntry(fs, entry, options)
        purged++
      } catch {
        /* being restored or removed concurrently; retry next sweep */
      }
    })
    return purged
  })
}

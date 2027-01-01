import { mapConcurrent } from '@salplabs/task-queue'
import type { FsEntry, ProjectFileSystem } from './contracts'
import { decodeFileText } from './fileText'
import { joinProjectPath, normalizeProjectPath, splitProjectPath } from './paths'
import { PROJECT_IGNORE_CONTENTS, PROJECT_IGNORE_FILE, PROJECT_INTERNAL_DIR } from './projectLayout'

/** Narrow helper — DOM lib typings omit async iterators on directory handles. */
export type DirectoryEntriesHandle = FileSystemDirectoryHandle & {
  entries: () => AsyncIterableIterator<[string, FileSystemHandle]>
}

/** Chromium File System Access `move` (not in all TS DOM libs). */
type MovableHandle = FileSystemHandle & {
  move?: (parent: FileSystemDirectoryHandle, name?: string) => Promise<void>
}

type DirectoryCache = Map<string, FileSystemDirectoryHandle>

// A handle may reject with a DOMException from a different realm.
function handleErrorName(error: unknown) {
  return typeof error === 'object' && error !== null && 'name' in error ? error.name : undefined
}

function directoryCacheKey(path: string): string {
  return normalizeProjectPath(path)
}

async function resolveDirectory(
  root: FileSystemDirectoryHandle,
  path: string,
  create = false,
  cache?: DirectoryCache
): Promise<FileSystemDirectoryHandle> {
  const normalized = normalizeProjectPath(path)
  if (!normalized) {
    return root
  }
  if (!create && cache) {
    const cached = cache.get(directoryCacheKey(normalized))
    if (cached) return cached
  }
  let current = root
  let walked = ''
  for (const segment of splitProjectPath(normalized)) {
    walked = walked ? `${walked}/${segment}` : segment
    if (create && walked === PROJECT_INTERNAL_DIR) {
      current = await openInternal(root, current, segment)
      continue
    }
    current = await current.getDirectoryHandle(segment, { create })
    if (!create && cache) cache.set(directoryCacheKey(walked), current)
  }
  return current
}

/** Project roots whose `salp/.local/.gitignore` is known to exist, so writes below
 * `salp/.local` skip the check; removing `salp/.local` or the file forgets the root. */
const ignoredRoots = new WeakSet<FileSystemDirectoryHandle>()

/** Open `salp/.local` for a write, keeping it out of git. Opening it without
 * `create` first costs nothing when it exists; when it does not, it was
 * deleted (perhaps outside Salp, by `git clean`) and its ignore file with it. */
async function openInternal(
  root: FileSystemDirectoryHandle,
  parent: FileSystemDirectoryHandle,
  name: string
): Promise<FileSystemDirectoryHandle> {
  let internal: FileSystemDirectoryHandle
  try {
    internal = await parent.getDirectoryHandle(name)
  } catch (cause) {
    if (!(cause instanceof Error) || cause.name !== 'NotFoundError') throw cause
    internal = await parent.getDirectoryHandle(name, { create: true })
    ignoredRoots.delete(root)
  }
  if (!ignoredRoots.has(root)) {
    await ignoreInternal(internal)
    ignoredRoots.add(root)
  }
  return internal
}

/** Keep `salp/.local` out of git; mirrors `NativeFs`. Best effort: a missing ignore
 * file never fails the write, and one the user edited stays. */
async function ignoreInternal(internal: FileSystemDirectoryHandle): Promise<void> {
  try {
    await internal.getFileHandle(PROJECT_IGNORE_FILE)
    return
  } catch {
    // Missing: create it below.
  }
  try {
    const file = await internal.getFileHandle(PROJECT_IGNORE_FILE, { create: true })
    const writable = await file.createWritable()
    await writable.write(PROJECT_IGNORE_CONTENTS)
    await writable.close()
  } catch {
    // Best effort.
  }
}

function foldCase(name: string): string {
  return name.toLowerCase().toUpperCase()
}

export function aliasKey(name: string): string {
  return foldCase(name.normalize())
}

type AuthoredDirectory = { handle: FileSystemDirectoryHandle; path: string }
type DirectoryListing = {
  entries: Array<[string, FileSystemHandle]>
  byName: Map<string, FileSystemHandle>
  iterator: AsyncIterableIterator<[string, FileSystemHandle]>
  complete: boolean
  pending?: Promise<void>
}

/** Share ancestor traversal only while list requests overlap (an Explorer refresh).
 * Dropping the scope between requests keeps external renames and casing visible.
 */
function createListingScope(root: FileSystemDirectoryHandle, requireAuthoredName = false) {
  const directories = new Map<string, Promise<AuthoredDirectory>>()
  const listings = new Map<string, DirectoryListing>()
  directories.set('', Promise.resolve({ handle: root, path: '' }))

  function remember<K, V>(cache: Map<K, Promise<V>>, key: K, load: () => Promise<V>): Promise<V> {
    const existing = cache.get(key)
    if (existing) return existing
    const pending = load().catch(error => {
      if (cache.get(key) === pending) cache.delete(key)
      throw error
    })
    cache.set(key, pending)
    return pending
  }

  function getListing(directory: AuthoredDirectory): DirectoryListing {
    const existing = listings.get(directory.path)
    if (existing) return existing
    const listing: DirectoryListing = {
      entries: [],
      byName: new Map(),
      iterator: (directory.handle as DirectoryEntriesHandle).entries(),
      complete: false
    }
    listings.set(directory.path, listing)
    return listing
  }

  function advance(directory: AuthoredDirectory, listing: DirectoryListing): Promise<void> {
    if (listing.pending) return listing.pending
    const pending = (async () => {
      try {
        const next = await listing.iterator.next()
        if (next.done) listing.complete = true
        else {
          listing.entries.push(next.value)
          listing.byName.set(...next.value)
        }
      } catch (error) {
        if (listings.get(directory.path) === listing) listings.delete(directory.path)
        try {
          await listing.iterator.return?.()
        } catch {
          /* Preserve the enumeration error. */
        }
        throw error
      } finally {
        listing.pending = undefined
      }
    })()
    listing.pending = pending
    return pending
  }

  async function list(directory: AuthoredDirectory) {
    const listing = getListing(directory)
    while (!listing.complete) await advance(directory, listing)
    return listing
  }

  async function authoredName(
    parent: AuthoredDirectory,
    child: FileSystemDirectoryHandle,
    segment: string
  ) {
    const listing = getListing(parent)
    const compare = requireAuthoredName ? aliasKey : (name: string) => name.toLowerCase()
    const requested = compare(segment)
    const matches = (name: string) => compare(name) === requested
    const candidates: string[] = []
    let scanned = 0
    // Stop as soon as an exact name or a matching case alias is known. This
    // keeps individual expansion cheap while concurrent callers share next().
    while (true) {
      if (listing.byName.get(segment)?.kind === 'directory') return segment
      while (scanned < listing.entries.length) {
        const [name, handle] = listing.entries[scanned++]!
        if (handle.kind !== 'directory' || !matches(name)) continue
        candidates.push(name)
        if (typeof handle.isSameEntry === 'function' && (await handle.isSameEntry(child)))
          return name
      }
      if (listing.complete) break
      await advance(parent, listing)
    }
    // Handle aliases unrelated to casing without paying an identity round trip
    // for every sibling during ordinary, exactly spelled directory lookups.
    for (const [name, handle] of listing.entries) {
      if (
        handle.kind === 'directory' &&
        !matches(name) &&
        typeof handle.isSameEntry === 'function' &&
        (await handle.isSameEntry(child))
      )
        return name
    }
    // Some hosts compare handles by spelling even on case-insensitive volumes.
    if (candidates.length === 1) return candidates[0]!
    if (requireAuthoredName) {
      // If two normalization forms actually coexist, the volume distinguishes
      // them. Only a case alias of the requested form can be the target.
      if (new Set(candidates.map(name => name.normalize())).size < candidates.length) {
        const sameForm = candidates.filter(name => foldCase(name) === foldCase(segment))
        if (sameForm.length === 1) return sameForm[0]!
      }
      throw new Error(`Cannot determine the directory name for ${segment}.`)
    }
    return child.name || segment
  }

  async function dispose() {
    await Promise.all(
      [...listings.values()].map(async listing => {
        if (!listing.complete) await listing.iterator.return?.()
      })
    )
  }

  function resolve(path: string): Promise<AuthoredDirectory> {
    const normalized = normalizeProjectPath(path)
    return remember(directories, normalized, async () => {
      const parts = splitProjectPath(normalized)
      const segment = parts.pop()!
      const parent = await resolve(parts.join('/'))
      // Lookup must still succeed before accepting a case alias: a differently
      // spelled sibling can be a distinct directory on a case-sensitive volume.
      const child = await parent.handle.getDirectoryHandle(segment)
      let name = child.name || segment
      if (typeof (parent.handle as DirectoryEntriesHandle).entries === 'function') {
        name = await authoredName(parent, child, segment)
      }
      return { handle: child, path: joinProjectPath(parent.path, name) }
    })
  }

  return { resolve, list, dispose, users: 0 }
}

function invalidateDirectoryCache(cache: DirectoryCache | undefined, path: string): void {
  if (!cache) return
  const normalized = directoryCacheKey(path)
  if (!normalized) {
    cache.clear()
    return
  }
  for (const key of [...cache.keys()]) {
    if (key === normalized || key.startsWith(`${normalized}/`)) {
      cache.delete(key)
    }
  }
  // Also drop parents so list/metadata of ancestors refresh after mutations.
  const parts = splitProjectPath(normalized)
  while (parts.length > 0) {
    parts.pop()
    const parent = parts.join('/')
    if (parent) cache.delete(directoryCacheKey(parent))
  }
}

async function resolveParent(
  root: FileSystemDirectoryHandle,
  path: string,
  create = false,
  cache?: DirectoryCache
): Promise<{ parent: FileSystemDirectoryHandle; name: string }> {
  const parts = splitProjectPath(path)
  if (parts.length === 0) {
    throw new Error('Cannot resolve empty path')
  }
  const name = parts.pop()!
  const parent = await resolveDirectory(root, parts.join('/'), create, cache)
  return { parent, name }
}

async function tryNativeMove(
  handle: MovableHandle,
  destParent: FileSystemDirectoryHandle,
  destName: string
): Promise<boolean> {
  if (typeof handle.move !== 'function') {
    return false
  }
  try {
    await handle.move(destParent, destName)
    return true
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'NotSupportedError') return false
    throw cause
  }
}

type CopiedFile = {
  source: FileSystemFileHandle
  sourceParent: FileSystemDirectoryHandle
  parent: FileSystemDirectoryHandle
  name: string
  copy: string
}

const COMPARED_BYTES = 1024 * 1024

/** Disk-backed Files can change beneath us. Digest the very chunks we hand to the writer. */
async function digestFile(file: File, writable?: FileSystemWritableFileStream) {
  let digest = ''
  for (let start = 0; start < file.size; start += COMPARED_BYTES) {
    const bytes = await file.slice(start, start + COMPARED_BYTES).arrayBuffer()
    const [hash] = await Promise.all([
      crypto.subtle.digest('SHA-256', bytes),
      writable?.write(bytes)
    ])
    digest += String.fromCharCode(...new Uint8Array(hash))
  }
  return digest
}

type Write<T> = (writable: FileSystemWritableFileStream) => Promise<T>

/** `confirm` runs once everything is written, but before it replaces what the file has. */
async function writeFile<T>(
  target: FileSystemFileHandle,
  write: Write<T>,
  confirm?: () => Promise<void>
): Promise<T> {
  const writable = await target.createWritable()
  try {
    const result = await write(writable)
    await confirm?.()
    await writable.close()
    return result
  } catch (cause) {
    await writable.abort?.().catch(() => {})
    throw cause
  }
}

/**
 * Browsers can't create a file only if it's new, so one that another program made meanwhile
 * shows by what is in it.
 */
async function writeNewFile<T>(
  parent: FileSystemDirectoryHandle,
  name: string,
  write: Write<T>,
  path = name
): Promise<T> {
  const target = await parent.getFileHandle(name, { create: true })
  return writeFile(target, write, async () => {
    if ((await target.getFile()).size > 0)
      throw new Error(`Cannot write to an existing destination: ${path}`)
  })
}

/** Writes what `source` has. A move gets to know what that was. */
const contentsOf =
  (source: FileSystemFileHandle, move: boolean): Write<string> =>
  async writable => {
    const file = await source.getFile()
    if (move) return digestFile(file, writable)
    await writable.write(file)
    return ''
  }

/** Returns the files it copied, and the folders below `source` with each one behind its parent. */
async function copyDirectoryRecursive(
  source: DirectoryEntriesHandle,
  dest: FileSystemDirectoryHandle,
  move: boolean
) {
  const pending: Array<[DirectoryEntriesHandle, FileSystemDirectoryHandle]> = [[source, dest]]
  const copied: CopiedFile[] = []
  const folders: Array<{ parent: FileSystemDirectoryHandle; name: string }> = []
  while (pending.length) {
    const [directory, target] = pending.pop()!
    const files: Array<[string, FileSystemFileHandle]> = []
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind === 'directory') {
        folders.push({ parent: directory, name })
        pending.push([
          handle as DirectoryEntriesHandle,
          await target.getDirectoryHandle(name, { create: true })
        ])
      } else files.push([name, handle as FileSystemFileHandle])
    }
    // One directory queue and bounded file workers, rather than unbounded
    // recursive concurrency or sequential reads/writes per file.
    await mapConcurrent(files, 8, async ([name, handle]) => {
      const copy = await writeNewFile(target, name, contentsOf(handle, move))
      if (move) copied.push({ source: handle, sourceParent: directory, parent: target, name, copy })
    })
  }
  return { copied, folders }
}

const digestOf = async (handle: FileSystemFileHandle) => digestFile(await handle.getFile())

/** Removes the source of a copy. If it changed since, the new version is copied first. */
async function removeCopied({ source, sourceParent, parent, name, copy }: CopiedFile) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const target = await parent.getFileHandle(name)
    const destination = await digestOf(target)
    // Last, so that little time is left to change it before it goes.
    const original = await digestOf(source)
    if (original === destination) return sourceParent.removeEntry(source.name)
    const assertCopy = (found: string) => {
      if (found !== copy)
        throw new Error(`“${name}” changed in both places while it moved, so both files were kept.`)
    }
    assertCopy(destination)
    copy = await writeFile(target, contentsOf(source, true), async () =>
      assertCopy(await digestOf(target))
    )
  }
  // Something keeps writing to it, so it stays where it is.
}

async function removeEmptyDirectory(parent: FileSystemDirectoryHandle, name: string) {
  try {
    // Fails if a file has taken its place.
    await parent.getDirectoryHandle(name)
    await parent.removeEntry(name)
  } catch (error) {
    // Another program changed something there during the copy.
    const reasons: unknown[] = ['InvalidModificationError', 'TypeMismatchError', 'NotFoundError']
    if (!reasons.includes(handleErrorName(error))) throw error
  }
}

async function assertDestinationMissing(
  parent: FileSystemDirectoryHandle,
  name: string,
  path: string
): Promise<void> {
  try {
    await parent.getDirectoryHandle(name)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    if (error.name === 'NotFoundError') return
    // A file at the requested name also occupies the destination.
    if (error.name !== 'TypeMismatchError') throw error
  }
  throw new Error(`Cannot write to an existing destination: ${path}`)
}

async function sameDirectory(
  root: FileSystemDirectoryHandle,
  source: FileSystemDirectoryHandle,
  sourcePath: string,
  ancestor: FileSystemDirectoryHandle,
  prefix: string
): Promise<boolean> {
  if (sourcePath === prefix || (await source.isSameEntry(ancestor))) return true
  // Some hosts compare handles by spelling. If two possible aliases both
  // resolved, require a listing that proves they are distinct siblings.
  if (aliasKey(sourcePath) !== aliasKey(prefix)) return false
  const scope = createListingScope(root, true)
  try {
    return (await scope.resolve(sourcePath)).path === (await scope.resolve(prefix)).path
  } finally {
    await scope.dispose()
  }
}

async function transferEntry(
  root: FileSystemDirectoryHandle,
  from: string,
  to: string,
  operation: 'copy' | 'rename'
): Promise<void> {
  const move = operation === 'rename'
  const { parent: fromParent, name: fromName } = await resolveParent(root, from)
  const source = await fromParent.getFileHandle(fromName).catch(error => {
    if (error?.name !== 'TypeMismatchError') throw error
    return fromParent.getDirectoryHandle(fromName)
  })
  if (source.kind === 'directory') {
    const sourcePath = normalizeProjectPath(from)
    const parts = splitProjectPath(to)
    const depth = splitProjectPath(from).length
    if (parts.length > depth) {
      // Check the existing ancestor before creating missing parents inside it.
      const prefix = parts.slice(0, depth).join('/')
      const ancestor = await resolveDirectory(root, prefix).catch(error => {
        if (error?.name === 'NotFoundError') return null
        throw error
      })
      if (ancestor && (await sameDirectory(root, source, sourcePath, ancestor, prefix)))
        throw new Error('Cannot copy an entry into itself or one of its children.')
    }
  }
  const { parent, name } = await resolveParent(root, to, true)
  await assertDestinationMissing(parent, name, to)
  if (move && (await tryNativeMove(source, parent, name))) return
  if (source.kind === 'file') {
    const copy = await writeNewFile(parent, name, contentsOf(source, move), to)
    if (move) await removeCopied({ source, sourceParent: fromParent, parent, name, copy })
    return
  }
  const target = await parent.getDirectoryHandle(name, { create: true })
  const { copied, folders } = await copyDirectoryRecursive(
    source as DirectoryEntriesHandle,
    target,
    move
  )
  if (!move) return
  await mapConcurrent(copied, 8, removeCopied)
  for (const folder of folders.reverse()) await removeEmptyDirectory(folder.parent, folder.name)
  await removeEmptyDirectory(fromParent, fromName)
}

export function createHandleFileSystem(root: FileSystemDirectoryHandle): ProjectFileSystem {
  const directories: DirectoryCache = new Map()
  let listingScope: ReturnType<typeof createListingScope> | undefined

  async function mutate<T>(paths: string[], action: () => Promise<T>): Promise<T> {
    listingScope = undefined
    try {
      return await action()
    } finally {
      listingScope = undefined
      for (const path of paths) invalidateDirectoryCache(directories, path)
    }
  }

  // A directory transfer also owns all destinations below it. Lock before
  // resolving or creating parents, across tabs and overlapping project roots.
  function transfer(from: string, to: string, operation: 'copy' | 'rename') {
    return navigator.locks.request('salp.fs.transfer', () =>
      mutate(operation === 'rename' ? [from, to] : [to], () =>
        transferEntry(root, from, to, operation)
      )
    )
  }

  return {
    async list(path = ''): Promise<FsEntry[]> {
      const scope = (listingScope ??= createListingScope(root))
      scope.users++
      try {
        const directory = await scope.resolve(path)
        const listing = await scope.list(directory)
        const entries: FsEntry[] = listing.entries.map(([name, handle]) => ({
          name,
          path: joinProjectPath(directory.path, name),
          kind: handle.kind === 'directory' ? 'directory' : 'file'
        }))
        entries.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
          return a.name.localeCompare(b.name)
        })
        return entries
      } finally {
        if (--scope.users === 0) {
          if (listingScope === scope) listingScope = undefined
          await scope.dispose()
        }
      }
    },

    async readText(path: string): Promise<string> {
      const { parent, name } = await resolveParent(root, path, false, directories)
      const fileHandle = await parent.getFileHandle(name)
      const file = await fileHandle.getFile()
      return decodeFileText(path, await file.arrayBuffer())
    },

    async readBytes(path: string): Promise<Uint8Array> {
      const { parent, name } = await resolveParent(root, path, false, directories)
      const fileHandle = await parent.getFileHandle(name)
      const file = await fileHandle.getFile()
      return new Uint8Array(await file.arrayBuffer())
    },

    async writeText(path: string, content: string): Promise<void> {
      await mutate([path], async () => {
        const { parent, name } = await resolveParent(root, path, true, directories)
        const fileHandle = await parent.getFileHandle(name, { create: true })
        const writable = await fileHandle.createWritable()
        await writable.write(content)
        await writable.close()
      })
    },

    async writeBytes(path: string, bytes: Uint8Array): Promise<void> {
      await mutate([path], async () => {
        const { parent, name } = await resolveParent(root, path, true, directories)
        const fileHandle = await parent.getFileHandle(name, { create: true })
        const writable = await fileHandle.createWritable()
        const copy = new Uint8Array(bytes.byteLength)
        copy.set(bytes)
        await writable.write(copy)
        await writable.close()
      })
    },

    async createFile(path: string, content = ''): Promise<void> {
      await mutate([path], async () => {
        const { parent, name } = await resolveParent(root, path, true, directories)
        await assertDestinationMissing(parent, name, path)
        await writeNewFile(parent, name, writable => writable.write(content), path)
      })
    },

    async createDirectory(path: string): Promise<void> {
      await mutate([path], async () => {
        await resolveDirectory(root, path, true, directories)
      })
    },

    async remove(path: string): Promise<void> {
      const normalized = normalizeProjectPath(path)
      if (
        normalized === PROJECT_INTERNAL_DIR ||
        normalized === `${PROJECT_INTERNAL_DIR}/${PROJECT_IGNORE_FILE}`
      )
        ignoredRoots.delete(root)
      await mutate([path], async () => {
        const { parent, name } = await resolveParent(root, path, false, directories)
        await parent.removeEntry(name, { recursive: true })
      })
    },

    async writeFiles(files) {
      const seen = new Set<string>()
      const writes = files.map(file => {
        const parts = splitProjectPath(file.path)
        const name = parts.pop()
        const path = normalizeProjectPath(file.path)
        if (!name || seen.has(path))
          throw new Error('File batch has an empty or duplicate destination')
        seen.add(path)
        return { ...file, name, parent: parts.join('/') }
      })
      await mutate(
        writes.map(file => file.path),
        async () => {
          const parents = new Map<string, Promise<FileSystemDirectoryHandle>>()
          await mapConcurrent(writes, 8, async file => {
            let directory = parents.get(file.parent)
            if (!directory) {
              directory = resolveDirectory(root, file.parent, true)
              parents.set(file.parent, directory)
            }
            const handle = await (await directory).getFileHandle(file.name, { create: true })
            const writable = await handle.createWritable()
            try {
              await writable.write(
                file.bytes.buffer instanceof ArrayBuffer
                  ? new Uint8Array(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength)
                  : file.bytes.slice()
              )
              await writable.close()
            } catch (cause) {
              await writable.abort?.().catch(() => {})
              throw cause
            }
          })
        }
      )
    },
    async rename(from: string, to: string): Promise<void> {
      await transfer(from, to, 'rename')
    },

    async copy(from: string, to: string): Promise<void> {
      await transfer(from, to, 'copy')
    },

    async exists(path: string): Promise<boolean> {
      try {
        const parts = splitProjectPath(path)
        if (parts.length === 0) {
          return true
        }
        const name = parts[parts.length - 1]!
        const parent = await resolveDirectory(
          root,
          parts.slice(0, -1).join('/'),
          false,
          directories
        )
        try {
          await parent.getFileHandle(name)
          return true
        } catch (error) {
          if (handleErrorName(error) !== 'TypeMismatchError') throw error
          await parent.getDirectoryHandle(name)
          return true
        }
      } catch (error) {
        if (handleErrorName(error) === 'NotFoundError') return false
        throw error
      }
    }
  }
}

export async function getOpfsRoot(): Promise<FileSystemDirectoryHandle> {
  if (!navigator.storage?.getDirectory) {
    throw new Error('Origin Private File System is not available in this browser.')
  }
  try {
    return await navigator.storage.getDirectory()
  } catch (cause) {
    // Safari fails with `UnknownError` in a private window and Firefox with `SecurityError`.
    const name = handleErrorName(cause)
    if (name !== 'UnknownError' && name !== 'SecurityError') throw cause
    throw new Error(
      "Salp can't store files in this window. Private windows don't allow it, so open Salp in a normal window.",
      { cause }
    )
  }
}

export async function getOpfsProjectsDir(create = true): Promise<FileSystemDirectoryHandle> {
  const root = await getOpfsRoot()
  return root.getDirectoryHandle('projects', { create })
}

export async function getOrCreateChildDirectory(
  parent: FileSystemDirectoryHandle,
  name: string
): Promise<FileSystemDirectoryHandle> {
  return parent.getDirectoryHandle(name, { create: true })
}

export async function directoryHasConfig(root: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    await root.getFileHandle('config.json')
    return true
  } catch (error) {
    if (error instanceof Error && error.name === 'NotFoundError') return false
    throw error
  }
}

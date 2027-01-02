import { handleErrorName } from './directoryHandles'
import { directoryListings, sameDirectory, type DirectoryEntriesHandle } from './directoryListings'
import { mapConcurrent } from '@salplabs/task-queue'
import type { ProjectFileSystem } from './contracts'
import { decodeFileText } from './fileText'
import { normalizeProjectPath, splitProjectPath } from './paths'
import { PROJECT_IGNORE_CONTENTS, PROJECT_IGNORE_FILE, PROJECT_INTERNAL_DIR } from './projectLayout'

/** Chromium File System Access `move` (not in all TS DOM libs). */
type MovableHandle = FileSystemHandle & {
  move?: (parent: FileSystemDirectoryHandle, name?: string) => Promise<void>
}

type DirectoryCache = Map<string, FileSystemDirectoryHandle>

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
    const cached = cache.get(normalized)
    if (cached) return cached
  }
  let current = root
  let walked = ''
  for (const segment of normalized.split('/')) {
    walked = walked ? `${walked}/${segment}` : segment
    if (create && walked === PROJECT_INTERNAL_DIR) {
      current = await openInternal(root, current, segment)
      continue
    }
    current = await current.getDirectoryHandle(segment, { create })
    if (!create && cache) cache.set(walked, current)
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

function invalidateDirectoryCache(cache: DirectoryCache, path: string): void {
  const normalized = normalizeProjectPath(path)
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
  const parts = normalized.split('/')
  while (parts.length > 0) {
    parts.pop()
    const parent = parts.join('/')
    if (parent) cache.delete(parent)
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
  removed: boolean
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

/** Returns the files it copied, and the folders in both places with each one behind its parent. */
async function copyDirectoryRecursive(
  source: DirectoryEntriesHandle,
  dest: FileSystemDirectoryHandle,
  move: boolean
) {
  const pending: Array<[DirectoryEntriesHandle, FileSystemDirectoryHandle]> = [[source, dest]]
  const copied: CopiedFile[] = []
  const folders: Array<Record<'parent' | 'target', FileSystemDirectoryHandle> & { name: string }> =
    []
  while (pending.length) {
    const [directory, target] = pending.pop()!
    const files: Array<[string, FileSystemFileHandle]> = []
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind === 'directory') {
        folders.push({ parent: directory, target, name })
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
      if (move)
        copied.push({
          source: handle,
          sourceParent: directory,
          parent: target,
          name,
          copy,
          removed: false
        })
    })
  }
  return { copied, folders }
}

const digestOf = async (handle: FileSystemFileHandle) => digestFile(await handle.getFile())

/** Removes the source of a copy. If it changed since, the new version is copied first. */
async function removeCopied(file: CopiedFile) {
  const { source, sourceParent, parent, name } = file
  for (let attempt = 0; attempt < 3; attempt++) {
    const target = await parent.getFileHandle(name)
    const destination = await digestOf(target)
    // Last, so that little time is left to change it before it goes.
    const original = await digestOf(source)
    if (original === destination) {
      await sourceParent.removeEntry(source.name)
      file.copy = destination
      file.removed = true
      return
    }
    const assertCopy = (found: string) => {
      if (found !== file.copy)
        throw new Error(`“${name}” changed in both places while it moved, so both files were kept.`)
    }
    assertCopy(destination)
    file.copy = await writeFile(target, contentsOf(source, true), async () =>
      assertCopy(await digestOf(target))
    )
  }
  // Something keeps writing to it, so it stays where it is.
}

/** One file can't be removed from its old place, so all of them go back there. */
async function returnCopied(copied: readonly CopiedFile[]) {
  await mapConcurrent(copied, 8, async ({ source, sourceParent, parent, name, copy, removed }) => {
    try {
      let original = await sourceParent.getFileHandle(source.name).catch(error => {
        if (removed && handleErrorName(error) === 'NotFoundError') return null
        throw error
      })
      if (!original) {
        const target = await parent.getFileHandle(name)
        if ((await digestOf(target)) !== copy) return
        await writeNewFile(sourceParent, source.name, contentsOf(target, false))
        original = await sourceParent.getFileHandle(source.name)
      }
      // Either path may have been replaced during recovery.
      if ((await digestOf(original)) !== copy) return
      if ((await digestOf(await parent.getFileHandle(name))) !== copy) return
      await parent.removeEntry(name)
    } catch {
      // Keep the copy. The caller reports why the move has failed.
    }
  })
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
    if (!move) return
    const file = { source, sourceParent: fromParent, parent, name, copy, removed: false }
    return removeCopied(file).catch(async error => {
      await returnCopied([file])
      throw error
    })
  }
  const target = await parent.getDirectoryHandle(name, { create: true })
  const { copied, folders } = await copyDirectoryRecursive(
    source as DirectoryEntriesHandle,
    target,
    move
  )
  if (!move) return
  try {
    await mapConcurrent(copied, 8, removeCopied)
  } catch (error) {
    await returnCopied(copied)
    const created = [...folders.reverse(), { target: parent, name }]
    for (const folder of created)
      await removeEmptyDirectory(folder.target, folder.name).catch(() => {})
    throw error
  }
  for (const folder of folders.reverse()) await removeEmptyDirectory(folder.parent, folder.name)
  await removeEmptyDirectory(fromParent, fromName)
}

export function createHandleFileSystem(root: FileSystemDirectoryHandle): ProjectFileSystem {
  const directories: DirectoryCache = new Map()
  const listings = directoryListings(root)

  async function mutate<T>(paths: string[], action: () => Promise<T>): Promise<T> {
    listings.invalidate()
    try {
      return await action()
    } finally {
      listings.invalidate()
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
    list: listings.list,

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

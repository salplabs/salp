import type { FsEntry } from './contracts'
import { joinProjectPath, normalizeProjectPath, splitProjectPath } from './paths'

/** Narrow helper — DOM lib typings omit async iterators on directory handles. */
export type DirectoryEntriesHandle = FileSystemDirectoryHandle & {
  entries: () => AsyncIterableIterator<[string, FileSystemHandle]>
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

export async function sameDirectory(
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

export function directoryListings(root: FileSystemDirectoryHandle) {
  let listingScope: ReturnType<typeof createListingScope> | undefined
  return {
    invalidate() {
      listingScope = undefined
    },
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
    }
  }
}

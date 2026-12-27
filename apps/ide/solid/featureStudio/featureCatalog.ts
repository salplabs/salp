/**
 * What Create Feature browses, without Solid: base lists cached per kind,
 * source and index revision (so a search across kinds lists each kind
 * once, not per keystroke), the project's pinned bases and the viewer's
 * recent ones.
 */
import {
  filterFeatureBases,
  type FeatureBase,
  type FeatureBaseRef,
  type FeatureBrowseSource,
  type FeatureSource
} from '~/shared/featurePlanning'

type ListBases = (
  kind: string,
  source: FeatureSource,
  signal: AbortSignal
) => Promise<FeatureBase[]>

/** Settles with `promise`, or rejects as soon as `signal` aborts; the work itself carries on. */
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      cause => {
        signal.removeEventListener('abort', abort)
        reject(cause)
      }
    )
  })
}

/** What a list is valid for: its project and index revision, and the vanilla release. */
export type BaseListKeys = {
  owner: string | null
  revision: string | number
  vanilla: string | null
}

type BaseCatalog = {
  /**
   * Bases of `kind`; `both` lists project bases first. A list is shared by
   * every caller; a caller's signal only stops its own wait.
   */
  list(
    kind: string,
    source: FeatureBrowseSource,
    keys: BaseListKeys,
    signal?: AbortSignal
  ): Promise<FeatureBase[]>
  /** Forget every list, such as after creating a feature. */
  clear(): void
}

export function createBaseCatalog(listBases: ListBases): BaseCatalog {
  const lists = new Map<string, Promise<FeatureBase[]>>()
  let project: string | null = null

  function one(kind: string, source: FeatureSource, key: string) {
    let entry = lists.get(key)
    if (!entry) {
      // Owned by the cache, not the first caller: aborting one wait must not fail the others.
      entry = listBases(kind, source, new AbortController().signal)
      lists.set(key, entry)
      entry.catch(() => {
        if (lists.get(key) === entry) lists.delete(key)
      })
    }
    return entry
  }

  return {
    list(kind, source, keys, signal) {
      const current = `${keys.owner}\0${keys.revision}`
      if (current !== project) {
        // Project lists belong to one project and index revision; vanilla lists to their release.
        for (const key of [...lists.keys()]) if (key.startsWith('project\0')) lists.delete(key)
        project = current
      }
      const own = () => one(kind, 'project', `project\0${kind}`)
      const vanilla = () =>
        keys.vanilla
          ? one(kind, 'vanilla', `vanilla\0${keys.vanilla}\0${kind}`)
          : Promise.resolve([])
      const work =
        source === 'project'
          ? own()
          : source === 'vanilla'
            ? vanilla()
            : source === 'template'
              ? one(kind, 'template', `template\0${kind}`)
              : Promise.all([own(), vanilla()]).then(([mine, game]) => [...mine, ...game])
      return abortable(work, signal)
    },
    clear() {
      lists.clear()
    }
  }
}

/** A base's short name: its identifier without the namespace. */
export const shortName = (identifier: string) => identifier.slice(identifier.indexOf(':') + 1)

const RECENTS_KEY = 'salp.featureStudio.recents'
const RECENTS_LIMIT = 8

/** The bases this viewer started from most recently, newest first. */
export function readRecents(): FeatureBaseRef[] {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(RECENTS_KEY) ?? '[]') as unknown
    if (!Array.isArray(value)) return []
    return value.filter(
      (entry): entry is FeatureBaseRef =>
        !!entry &&
        typeof entry.kind === 'string' &&
        (entry.source === 'project' || entry.source === 'vanilla') &&
        typeof entry.path === 'string'
    )
  } catch {
    return []
  }
}

/** Remember a base as the newest recent; returns the new list. */
export function rememberRecent(ref: FeatureBaseRef): FeatureBaseRef[] {
  const next = [
    { kind: ref.kind, source: ref.source, path: ref.path },
    ...readRecents().filter(
      entry => !(entry.kind === ref.kind && entry.source === ref.source && entry.path === ref.path)
    )
  ].slice(0, RECENTS_LIMIT)
  try {
    globalThis.localStorage?.setItem(RECENTS_KEY, JSON.stringify(next))
  } catch {
    // A per-viewer convenience only.
  }
  return next
}

/** Whether `ref` names `base`: the same kind and source, and any of its variants. */
export function refersTo(ref: FeatureBaseRef, base: FeatureBase): boolean {
  return (
    ref.kind === base.kind &&
    ref.source === base.source &&
    (ref.path === base.path || base.variants.some(variant => variant.path === ref.path))
  )
}

/** The bases of a kind that `refs` name and `bases` still lists, in `refs` order. */
export function listedBases(
  kind: string,
  refs: readonly FeatureBaseRef[],
  bases: readonly FeatureBase[]
): FeatureBase[] {
  const found: FeatureBase[] = []
  for (const ref of refs) {
    if (ref.kind !== kind) continue
    const base = bases.find(entry => refersTo(ref, entry))
    if (base && !found.includes(base)) found.push(base)
  }
  return found
}

/** Pin a base after the others, or unpin it (under any of its variants). */
export function togglePin(pins: readonly FeatureBaseRef[], base: FeatureBase): FeatureBaseRef[] {
  const kept = pins.filter(pin => !refersTo(pin, base))
  return kept.length < pins.length
    ? kept
    : [...pins, { kind: base.kind, source: base.source, path: base.path }]
}

/**
 * Drop pins of `kind` from `sources` that a complete list of those sources
 * no longer has; null when nothing changes. A source with nothing listed is
 * left alone, as a list that is still empty while a project indexes would be.
 */
export function prunePins(
  pins: readonly FeatureBaseRef[],
  kind: string,
  sources: readonly FeatureBaseRef['source'][],
  bases: readonly FeatureBase[]
): FeatureBaseRef[] | null {
  const listed = new Set(bases.map(base => base.source))
  const kept = pins.filter(
    pin =>
      pin.kind !== kind ||
      !sources.includes(pin.source) ||
      !listed.has(pin.source) ||
      bases.some(base => refersTo(pin, base))
  )
  return kept.length === pins.length ? null : kept
}

/** Matches of every kind for a search: each kind's list once, filtered per query. */
export type KindMatches<K> = { kind: K; all: FeatureBase[]; bases: FeatureBase[] }
export async function searchKinds<K extends { id: string }>(
  catalog: BaseCatalog,
  kinds: readonly K[],
  source: FeatureBrowseSource,
  keys: BaseListKeys,
  query: string,
  signal?: AbortSignal
): Promise<KindMatches<K>[]> {
  const lists = await Promise.all(
    kinds.map(async kind => {
      const all = await catalog.list(kind.id, source, keys, signal).catch(cause => {
        if (signal?.aborted) throw cause
        return [] as FeatureBase[]
      })
      return { kind, all, bases: filterFeatureBases(all, query) }
    })
  )
  return lists.filter(entry => entry.bases.length)
}

/** The second line of a card: where it lives inside its pack, without the kind's own folder. */
export function baseDetail(base: FeatureBase): string {
  return base.folder.split('/').slice(1).join('/')
}

/** A variant's label in the picker: `villager_v2` → `v2`, the newest marked. */
export function variantLabel(base: FeatureBase, path: string): string {
  const index = base.variants.findIndex(variant => variant.path === path)
  const variant = base.variants[index]
  if (!variant) return path
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/(\.[a-z0-9]+)+$/i, '')
  const version = /_(v\d+)$/i.exec(name)?.[1] ?? shortName(variant.identifier)
  return index === 0 ? `${version} (newest)` : version
}

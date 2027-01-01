import { mapConcurrent } from '@salplabs/task-queue'
import { visitEventRecords } from './config'
import type { ParticleAssetResolver, ParticleDocument } from './types'

export function documentValue(content: unknown, path: string): ParticleDocument {
  if (content && typeof content === 'object' && 'source' in content) {
    const source = (content as { source?: unknown }).source
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      const dependencies = (content as { dependencies?: unknown }).dependencies
      return {
        path,
        source: source as Record<string, unknown>,
        ...(Array.isArray(dependencies)
          ? {
              dependencies: dependencies.filter(
                (value): value is string => typeof value === 'string'
              )
            }
          : {})
      }
    }
  }
  return {
    path,
    source:
      content && typeof content === 'object' && !Array.isArray(content)
        ? (content as Record<string, unknown>)
        : {}
  }
}

/** Dependency reads and effect reloads in flight for one update. */
export const CONCURRENT_LOADS = 8

/** Document path → its loaded dependencies by the reference naming them. */
type DependencyGraph = Map<string, Map<string, ParticleDocument>>

type ParticleReference = {
  value: ParticleDocument | null | Promise<ParticleDocument | null>
  version: number
  pending: number
  invalidated?: boolean
}

function particleEventReferences(source: Record<string, unknown>): string[] {
  const references = new Set<string>()
  const effect = source.particle_effect
  const events =
    effect && typeof effect === 'object' && !Array.isArray(effect)
      ? (effect as Record<string, unknown>).events
      : undefined

  visitEventRecords(events, record => {
    const particleEffect = record.particle_effect
    if (particleEffect && typeof particleEffect === 'object' && !Array.isArray(particleEffect)) {
      const reference = (particleEffect as Record<string, unknown>).effect
      if (typeof reference === 'string' && reference.trim()) references.add(reference)
    }
  })
  return [...references]
}

export function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return !!value && typeof value === 'object' && typeof (value as Promise<T>).then === 'function'
}

type RegisteredDocument = { document: ParticleDocument; editedAt: number; edited: boolean }

export class ParticleDocuments {
  version = 0
  clearedAt = 0
  readonly #documents = new Map<string, RegisteredDocument>()
  // Event references are often namespace identifiers while the resolved
  // document is stored under a project path. Cache the reference separately so
  // every trigger does not repeat an asset-store lookup or JSON parse.
  readonly #particleReferenceCache = new Map<string, ParticleReference>()

  constructor(private readonly assets?: ParticleAssetResolver) {}

  get(path: string) {
    return this.#documents.get(path)?.document
  }

  invalidateReferences() {
    // A pending lookup can still finish if nobody requests it again.
    // Reuse its slot on a repeated lookup so the older read sees its successor
    // even if another edit invalidates the cache before it resolves.
    for (const [key, entry] of this.#particleReferenceCache) {
      if (entry.pending) entry.invalidated = true
      else this.#particleReferenceCache.delete(key)
    }
  }

  cancelPendingReads() {
    this.clearedAt = ++this.version
  }

  clearReferences() {
    this.#particleReferenceCache.clear()
  }

  register(document: ParticleDocument, edited = false) {
    if (!document.path) return
    const previous = this.#documents.get(document.path)
    if (!edited && previous?.document === document) return
    this.#documents.set(document.path, {
      document,
      edited,
      editedAt: edited ? ++this.version : (previous?.editedAt ?? 0)
    })
  }

  isPreparedEdit(document: ParticleDocument) {
    const current = document.path ? this.#documents.get(document.path) : undefined
    return current?.edited && current.document === document
  }

  afterEdits(document: ParticleDocument, version: number): ParticleDocument {
    const current = document.path ? this.#documents.get(document.path) : undefined
    return current && current.editedAt > version ? current.document : document
  }

  #particleReferenceKey(reference: string, sourcePath?: string): string {
    return `${sourcePath ?? ''}\u0000${reference}`
  }

  resolve(
    reference: string,
    sourcePath?: string,
    options: { refresh?: boolean } = {}
  ): Promise<ParticleDocument | null> | ParticleDocument | null {
    const key = this.#particleReferenceKey(reference, sourcePath)
    const cached = this.#particleReferenceCache.get(key)
    if (!options.refresh && cached && !cached.invalidated) {
      const value = cached.value
      return value && !isPromise(value) ? this.afterEdits(value, cached.version) : value
    }

    const version = this.version
    const entry = cached ?? { value: null, version, pending: 0 }
    const byPath = options.refresh ? undefined : this.#documents.get(reference)?.document
    const resolved = byPath ?? this.assets?.resolveParticle?.(reference, sourcePath)
    entry.version = version
    entry.invalidated = false
    if (isPromise(resolved)) {
      entry.pending++
      const release = () => {
        if (
          --entry.pending === 0 &&
          entry.invalidated &&
          this.#particleReferenceCache.get(key) === entry
        )
          this.#particleReferenceCache.delete(key)
      }
      const pending: Promise<ParticleDocument | null> = Promise.resolve(
        resolved as Promise<ParticleDocument | null>
      ).then(
        document => {
          release()
          if (!options.refresh) {
            if (version < this.clearedAt) return document
            if (entry.value !== pending) return entry.value
            if (document) document = this.afterEdits(document, version)
          }
          if (entry.value === pending) entry.value = document
          if (document) this.register(document)
          return document
        },
        error => {
          if (entry.value === pending) entry.invalidated = true
          release()
          throw error
        }
      )
      entry.value = pending
    } else {
      entry.value = resolved ?? null
      if (entry.value) this.register(entry.value)
    }
    this.#particleReferenceCache.set(key, entry)
    return entry.value
  }

  /** Start resolving event children before their first trigger without delaying the root. */
  primeEvents(document: ParticleDocument) {
    for (const reference of particleEventReferences(document.source)) {
      const pending = this.resolve(reference, document.path)
      if (isPromise(pending)) {
        void pending.catch(() => undefined)
      }
    }
  }

  async loadDependencies(document: ParticleDocument) {
    this.#flattenDependencies(document, await this.#loadDependencyGraph(document), new Set())
  }

  /** Load every reachable dependency, one level of the graph at a time. */
  async #loadDependencyGraph(root: ParticleDocument): Promise<DependencyGraph> {
    const version = this.version
    const graph: DependencyGraph = new Map()
    let level = [root]
    while (level.length > 0) {
      const sources = new Map<string, string[]>()
      for (const { path, dependencies } of level) {
        if (!path || graph.has(path)) continue
        graph.set(path, new Map())
        for (const dependency of dependencies ?? []) {
          const paths = sources.get(dependency)
          if (paths) paths.push(path)
          else sources.set(dependency, [path])
        }
      }
      const loaded = await mapConcurrent(
        [...sources],
        CONCURRENT_LOADS,
        async ([dependency, paths]) => {
          const found: ParticleDocument[] = []
          // One reference at a time per dependency: the first load usually
          // registers the document the other sources then find.
          for (const path of paths) {
            let resolved =
              this.#documents.get(dependency)?.document ?? (await this.resolve(dependency, path))
            if (!resolved) continue
            resolved = this.afterEdits(resolved, version)
            this.register(resolved)
            graph.get(path)!.set(dependency, resolved)
            found.push(resolved)
          }
          return found
        }
      )
      level = loaded.flat()
    }
    return graph
  }

  /** Give each loaded document the flat list of everything it depends on. */
  #flattenDependencies(
    document: ParticleDocument,
    graph: DependencyGraph,
    seen: Set<string>,
    prime = !this.isPreparedEdit(document)
  ) {
    const path = document.path
    if (!path || seen.has(path)) return
    seen.add(path)
    const dependencies = new Set<string>()
    for (const dependency of document.dependencies ?? []) {
      const resolved = graph.get(path)?.get(dependency)
      if (!resolved) {
        dependencies.add(dependency)
        continue
      }
      dependencies.add(resolved.path ?? dependency)
      const primeChild = prime && !this.isPreparedEdit(resolved)
      this.#flattenDependencies(resolved, graph, seen, primeChild)
      if (primeChild) this.primeEvents(resolved)
      for (const nested of resolved.dependencies ?? []) dependencies.add(nested)
    }
    document.dependencies = [...dependencies]
  }
}

import { sameAuthoredBytes } from './authoredPreconditions'

/** Structural transport capture consumed by build/lint adapters. */
type WorkspaceBinaryOverlay = { path: string; kind: 'binary-overlay'; bytes: Uint8Array }

export type WorkspaceAssetDocument = { path: string; source: Uint8Array }
type SourceEntry = { source: Uint8Array; dirty: boolean }

export function pathKey(path: string): string {
  const plain = path.includes('\\') ? path.replaceAll('\\', '/') : path
  return plain.startsWith('./') ? plain.slice(2) : plain
}

export type PathMove = readonly [from: string, to: string]

/** A file or folder and the related entries that move with it. Resolve each old path once. */
export class WorkspaceMove {
  readonly pairs: readonly PathMove[]
  constructor(
    readonly from: string,
    readonly to: string,
    companions: readonly PathMove[] = [],
    readonly adoptReadonly = false
  ) {
    this.pairs = [[from, to], ...companions]
  }

  destination(path: string): string | undefined {
    const key = pathKey(path)
    if (!key) return
    for (const [from, to] of this.pairs) {
      const prefix = pathKey(from)
      if (key === prefix || (key.startsWith(prefix) && key[prefix.length] === '/'))
        return to + key.slice(prefix.length)
    }
  }
}

/** Whether `path` is `folder` or a file in it. The empty path is the whole project. */
export function isPathInside(path: string, folder: string): boolean {
  const key = pathKey(path)
  const prefix = pathKey(folder).replace(/\/$/, '')
  return !prefix || key === prefix || key.startsWith(`${prefix}/`)
}

/** One activation owns live binary sources and their build-overlay snapshots. */
export class WorkspaceSources {
  private readonly sources = new Map<string, SourceEntry>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly anyListeners = new Set<(path: string) => void>()
  private closed = false
  private contentRevision = 0
  /** Cheap invalidation key for synchronous authored-input guards. */
  get revision(): number {
    return this.contentRevision
  }
  get active(): boolean {
    return !this.closed
  }

  /** Capture caller-owned bytes; reads and transport captures never expose mutable storage. */
  set(path: string, bytes: Uint8Array): void {
    this.setDocument(path, bytes, true)
  }

  setDocument(path: string, source: Uint8Array, dirty?: boolean): void {
    if (this.closed) return
    this.setRevision(path, source.slice(), dirty)
  }

  /** Share an encoded file revision. Its owner replaces the array on each edit. */
  setRevision(path: string, source: Uint8Array, dirty?: boolean): void {
    if (this.closed) return
    const key = pathKey(path)
    this.sources.set(key, {
      source,
      dirty: dirty ?? this.sources.get(key)?.dirty ?? false
    })
    this.notify(key)
  }

  get(path: string): WorkspaceAssetDocument | undefined {
    const key = pathKey(path)
    const source = this.sources.get(key)?.source
    return source ? { path: key, source: source.slice() } : undefined
  }

  has(path: string): boolean {
    return this.sources.has(pathKey(path))
  }

  getBytes(path: string): Uint8Array | null {
    const source = this.sources.get(pathKey(path))?.source
    return source?.slice() ?? null
  }

  /** A host write can finish after the next edit. Only clean the revision it wrote. */
  markSaved(path: string, saved: Uint8Array): void {
    const key = pathKey(path)
    const entry = this.sources.get(key)
    if (!entry || !sameAuthoredBytes(entry.source, saved)) return
    entry.dirty = false
    this.notify(key)
  }

  /** Every editor/preview byte read sees the same effective source. */
  async readBytes(
    path: string,
    readDisk: (path: string) => Promise<Uint8Array>
  ): Promise<Uint8Array> {
    if (this.closed) throw new Error('Workspace sources are closed')
    const live = this.getBytes(path)
    if (live) return live
    const bytes = await readDisk(path)
    if (this.closed) throw new Error('Workspace sources are closed')
    // An edit may have arrived while the disk read was pending.
    return this.getBytes(path) ?? bytes.slice()
  }

  delete(path: string): void {
    const key = pathKey(path)
    if (this.sources.delete(key)) this.notify(key)
  }

  /** Disk refreshes invalidate clean caches without discarding unsaved edits. */
  invalidate(path: string): void {
    for (const [key, entry] of this.sources) {
      if (!entry.dirty && isPathInside(key, path)) this.delete(key)
    }
  }

  removePath(path: string): void {
    for (const key of this.sources.keys()) {
      if (isPathInside(key, path)) this.delete(key)
    }
  }

  /** Return only the drafts whose old path the build session must retire. */
  remap(move: WorkspaceMove): PathMove[] {
    const drafts: PathMove[] = []
    for (const [key, entry] of [...this.sources]) {
      const target = move.destination(key)
      if (target === undefined) continue
      const next = pathKey(target)
      if (entry.dirty) drafts.push([key, next])
      this.sources.delete(key)
      this.sources.set(next, entry)
      this.notify(key)
      this.notify(next)
    }
    return drafts
  }

  /** Read the current revision when a pending move reaches the session. */
  captureDraft(path: string): WorkspaceBinaryOverlay | undefined {
    const entry = this.sources.get(pathKey(path))
    if (entry?.dirty) return { path, kind: 'binary-overlay', bytes: entry.source.slice() }
  }

  clear(): void {
    const keys = [...this.sources.keys()]
    this.sources.clear()
    for (const key of keys) this.notify(key)
  }

  dispose(): void {
    this.closed = true
    this.sources.clear()
    this.listeners.clear()
    this.anyListeners.clear()
  }

  subscribe(path: string, listener: () => void): () => void {
    if (this.closed) return () => undefined
    const key = pathKey(path)
    const listeners = this.listeners.get(key) ?? new Set<() => void>()
    listeners.add(listener)
    this.listeners.set(key, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size && this.listeners.get(key) === listeners) this.listeners.delete(key)
    }
  }

  /** Every document change, including buffers at paths nobody watched yet. */
  subscribeAll(listener: (path: string) => void): () => void {
    if (this.closed) return () => undefined
    this.anyListeners.add(listener)
    return () => this.anyListeners.delete(listener)
  }

  private notify(key: string): void {
    this.contentRevision++
    for (const listener of this.listeners.get(key) ?? []) listener()
    for (const listener of this.anyListeners) listener(key)
  }

  /** Dirty buffers as transport overlays; `include` skips paths before their bytes are copied. */
  capture(include?: (path: string) => boolean): WorkspaceBinaryOverlay[] {
    const overlays: WorkspaceBinaryOverlay[] = []
    for (const [path, { source, dirty }] of this.sources)
      if (dirty && (!include || include(path)))
        overlays.push({ path, kind: 'binary-overlay', bytes: source.slice() })
    return overlays
  }
}

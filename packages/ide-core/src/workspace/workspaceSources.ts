/** Structural transport capture consumed by build/lint adapters. */
type WorkspaceBinaryOverlay = { path: string; kind: 'binary-overlay'; bytes: Uint8Array }
type SourceChange = string | { path: string; kind?: string; bytes?: Uint8Array | number[] }

export type WorkspaceAssetDocument = { path: string; source: Uint8Array }
type SourceEntry = WorkspaceAssetDocument & { dirty: boolean }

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

  private key(path: string): string {
    return path.replaceAll('\\', '/').replace(/^\.\//, '')
  }

  /** Capture caller-owned bytes; reads and transport captures never expose mutable storage. */
  set(path: string, bytes: Uint8Array): void {
    this.setDocument(path, bytes, true)
  }

  setDocument(path: string, source: Uint8Array, dirty?: boolean): void {
    if (this.closed) return
    const key = this.key(path)
    this.sources.set(key, {
      path: key,
      source: source.slice(),
      dirty: dirty ?? this.sources.get(key)?.dirty ?? false
    })
    this.notify(key)
  }

  get(path: string): WorkspaceAssetDocument | undefined {
    const entry = this.sources.get(this.key(path))
    return entry ? { path: entry.path, source: entry.source.slice() } : undefined
  }

  getBytes(path: string): Uint8Array | null {
    const source = this.sources.get(this.key(path))?.source
    return source?.slice() ?? null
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
    const key = this.key(path)
    if (this.sources.delete(key)) this.notify(key)
  }

  /** Disk refreshes invalidate clean caches without discarding unsaved edits. */
  invalidate(path: string): void {
    for (const [key, entry] of this.sources) {
      if (!entry.dirty && this.contains(path, key)) this.delete(key)
    }
  }

  removePath(path: string): void {
    for (const key of this.sources.keys()) {
      if (this.contains(path, key)) this.delete(key)
    }
  }

  remap(from: string, to: string): void {
    const prefix = this.key(from).replace(/\/$/, '')
    const destination = this.key(to).replace(/\/$/, '')
    for (const [key, entry] of [...this.sources]) {
      if (!this.contains(prefix, key)) continue
      const next = `${destination}${key.slice(prefix.length)}`
      this.sources.delete(key)
      this.sources.set(next, { ...entry, path: next })
      this.notify(key)
      this.notify(next)
    }
  }

  private contains(path: string, key: string): boolean {
    const prefix = this.key(path).replace(/\/$/, '')
    return !prefix || key === prefix || key.startsWith(`${prefix}/`)
  }

  markClean(path: string): void {
    const source = this.sources.get(this.key(path))
    if (source) source.dirty = false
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
    const key = this.key(path)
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
    for (const { path, source, dirty } of this.sources.values())
      if (dirty && (!include || include(path)))
        overlays.push({ path, kind: 'binary-overlay', bytes: source.slice() })
    return overlays
  }

  restore(changes: readonly SourceChange[]): void {
    for (const change of changes) {
      if (typeof change !== 'string' && change.kind === 'binary-overlay' && change.bytes) {
        this.set(
          change.path,
          change.bytes instanceof Uint8Array ? change.bytes : Uint8Array.from(change.bytes)
        )
      }
    }
  }
}

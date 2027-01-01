export type AssetKind = 'particle' | 'texture' | 'geometry' | 'animation' | 'molang' | 'unknown'

export type AssetRevision = number | string

export type AssetContent = unknown

export type AssetRequest = {
  path: string
  kind: AssetKind
  from?: string
  revision?: AssetRevision
}

export type AssetChange = {
  path: string
  kind: AssetKind
  revision: AssetRevision
  content?: AssetContent
  /** An editor shows this. The file on disk can hold something else. */
  isOverlay?: boolean
  /** Shared, lazy JSONC snapshot for live document revisions. */
  parseDraft?: () => Promise<unknown>
}

export type AssetSource = {
  readText?: (request: AssetRequest) => Promise<string> | string
  readBytes?: (request: AssetRequest) => Promise<Uint8Array> | Uint8Array
  read?: (request: AssetRequest) => Promise<AssetContent | null> | AssetContent | null
}

export type AssetChangeListener = (change: AssetChange) => void

export class AssetChangeBus {
  private readonly listeners = new Set<AssetChangeListener>()

  subscribe(listener: AssetChangeListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  emit(change: AssetChange): void {
    for (const listener of this.listeners) listener(change)
  }
}

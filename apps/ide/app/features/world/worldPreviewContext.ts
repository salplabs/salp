import type { PreviewAssetStore } from '~/shared/preview/assetStore'

export type WorldPreviewContext = {
  /** Project index revision: changes when the layered index becomes ready or reindexes. */
  revision?: () => number
  /** Whether the project index has finished its first scan. */
  indexReady?: () => boolean
  /** Why the project index cannot answer, if it cannot. */
  indexError?: () => string | null
  /** Layered reads, for block images the service leaves to the client (JPEG, WebP). */
  readBytes?: (path: string) => Promise<Uint8Array>
  assetStore?: PreviewAssetStore
  /** The layered index's world block library. */
  requestWorldBlocks?: () => Promise<import('@salplabs/ide-runtime/browser').WorldBlocks>
  /** Block texture tiles for a batch of references, decoded by the service. */
  requestBlockTextures?: import('@salplabs/ide-runtime/browser').RequestBlockTextures
}

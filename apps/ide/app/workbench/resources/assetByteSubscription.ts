import type { AssetChangeListener } from '@salplabs/asset-source'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'

type AssetByteContext = {
  readBytes: (path: string) => Promise<Uint8Array>
  subscribeAssetChanges?: (listener: AssetChangeListener) => () => void
}

/** Reports what a file holds after it changed on disk. An older read never replaces a newer one. */
export function subscribeAssetBytes(
  context: AssetByteContext | null,
  path: string,
  listener: (bytes: Uint8Array) => void
): () => void {
  if (!context?.subscribeAssetChanges) return () => undefined
  let active = true
  let generation = 0
  const unsubscribe = context.subscribeAssetChanges(change => {
    if (!active || change.isOverlay || !sameDocumentPath(change.path, path)) return
    const current = ++generation
    const publish = (bytes: Uint8Array) => {
      if (active && current === generation) listener(new Uint8Array(bytes))
    }
    if (change.content instanceof Uint8Array) {
      publish(change.content)
      return
    }
    void context
      .readBytes(path)
      .then(publish)
      .catch(() => undefined)
  })
  return () => {
    if (!active) return
    active = false
    generation++
    unsubscribe()
  }
}

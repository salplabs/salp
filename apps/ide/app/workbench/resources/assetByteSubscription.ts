import type { AssetChangeListener } from '@salpland/asset-source'
import { sameDocumentPath } from '../editor/documentIdentity'

type AssetByteContext = {
  readBytes: (path: string) => Promise<Uint8Array>
  subscribeAssetChanges?: (listener: AssetChangeListener) => () => void
}

/** Keep asynchronous asset reads within their subscription and event generation. */
export function subscribeAssetBytes(
  context: AssetByteContext | null,
  path: string,
  listener: (bytes: Uint8Array) => void
): () => void {
  if (!context?.subscribeAssetChanges) return () => undefined
  let active = true
  let generation = 0
  const unsubscribe = context.subscribeAssetChanges(change => {
    if (!active || !sameDocumentPath(change.path, path)) return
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

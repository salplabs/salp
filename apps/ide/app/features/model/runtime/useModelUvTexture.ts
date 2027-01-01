import type { Accessor, Setter } from '@solidjs/signals'
import { createSignal } from '@solidjs/signals'
import {
  assetPathCandidates,
  type PreviewAssetStore,
  type PreviewTextureAsset
} from '~/shared/preview/assetStore'

type UseModelUvTextureOptions = {
  /** Read at call time — the selected path can be upgraded mid-load. */
  getTexturePath: () => string | null
  texturePaths: Accessor<string[]>
  setTexturePaths: Setter<string[]>
  /** Write the upgraded concrete path back to the panel without retriggering loads. */
  setTexturePathQuietly: (path: string) => void
}

/**
 * Owns UV-map background texture loading: asset resolution with candidate
 * extension fallbacks, decode, and stale-request suppression.
 */
export function useModelUvTexture(options: UseModelUvTextureOptions) {
  const [uvTextureUrl, setUvTextureUrl] = createSignal<string | null>(null)
  const [uvTextureSize, setUvTextureSize] = createSignal<{ width: number; height: number } | null>(
    null
  )
  const [uvTextureError, setUvTextureError] = createSignal<string | null>(null)
  let uvTextureAsset: PreviewTextureAsset | null = null
  let uvTextureRequest = 0

  async function updateUvTexture(
    path: string | null,
    context: { assetStore?: PreviewAssetStore | null } | null
  ) {
    const request = ++uvTextureRequest
    uvTextureAsset?.release()
    uvTextureAsset = null
    setUvTextureUrl(null)
    setUvTextureSize(null)
    setUvTextureError(null)
    if (!path || !context) return
    let pendingAsset: PreviewTextureAsset | null = null
    try {
      const store = context.assetStore
      if (!store) throw new Error('Preview asset store is unavailable.')
      for (const candidate of assetPathCandidates(path)) {
        let asset: PreviewTextureAsset | null = null
        try {
          asset = await store.resolveAsset(candidate)
          if (!asset) continue
          await asset.ready
        } catch {
          asset?.release()
          continue
        }
        if (request !== uvTextureRequest) {
          asset.release()
          return
        }
        pendingAsset = asset
        const image = new Image()
        image.src = asset.url
        await new Promise<void>((resolve, reject) => {
          image.onload = () => resolve()
          image.onerror = () => reject(new Error('Texture image could not be decoded.'))
        })
        if (request !== uvTextureRequest) {
          asset.release()
          pendingAsset = null
          return
        }
        uvTextureAsset = asset
        pendingAsset = null
        setUvTextureUrl(asset.url)
        setUvTextureSize({ width: image.naturalWidth, height: image.naturalHeight })
        if (candidate !== path) {
          const nextPaths = options
            .texturePaths()
            .map(entry => (entry === path ? asset!.resolvedPath : entry))
          if (!nextPaths.includes(asset.resolvedPath)) nextPaths.push(asset.resolvedPath)
          options.setTexturePaths(nextPaths)
          options.setTexturePathQuietly(asset.resolvedPath)
        }
        return
      }
      throw new Error('Texture file is unavailable.')
    } catch (err) {
      pendingAsset?.release()
      if (request !== uvTextureRequest) return
      setUvTextureError(err instanceof Error ? err.message : 'Texture is unavailable.')
    }
  }

  /** Adopt a preview-loaded texture and upgrade the selection to its path. */
  function usePreviewTexture(
    asset: { path: string; url: string },
    context: { assetStore?: PreviewAssetStore | null } | null
  ) {
    const selected = options.getTexturePath()
    if (!selected) return
    const matches =
      selected === asset.path ||
      asset.path === `${selected}.png` ||
      asset.path === `${selected}.jpg` ||
      asset.path === `${selected}.jpeg` ||
      asset.path === `${selected}.tga`
    if (!matches) return
    const texturePathsValue1 = options.texturePaths()
    if (selected !== asset.path) {
      if (!texturePathsValue1.includes(asset.path)) {
        options.setTexturePaths(
          texturePathsValue1.map(entry => (entry === selected ? asset.path : entry))
        )
        if (!texturePathsValue1.includes(asset.path))
          options.setTexturePaths([...texturePathsValue1, asset.path])
      }
      options.setTexturePathQuietly(asset.path)
    }
    void updateUvTexture(asset.path, context)
  }

  function onUvTextureLoad(event: Event) {
    const image = event.currentTarget as HTMLImageElement
    setUvTextureSize({ width: image.naturalWidth, height: image.naturalHeight })
  }

  function dispose() {
    uvTextureRequest += 1
    uvTextureAsset?.release()
    uvTextureAsset = null
  }

  return {
    uvTextureUrl,
    uvTextureSize,
    uvTextureError,
    updateUvTexture,
    usePreviewTexture,
    onUvTextureLoad,
    dispose
  }
}

import { assetPathCandidates, type PreviewTextureAsset } from '~/workbench/preview/assetStore'
import { missingTexture, type MissingAsset } from '~/workbench/preview/missingAssets'
import type { ModelPreviewPanelProps } from './types'

const FALLBACK_TEXTURE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** Loads texture files as URLs. Whoever loads one releases it. */
export function createPreviewTextures(props: ModelPreviewPanelProps) {
  /**
   * The image at `path`, decoded; one that is not there goes on the `absent`
   * list. Bedrock references normally omit the extension while the cache
   * stores the concrete image file, so this tries both forms.
   */
  async function loadTexture(
    path: string,
    absent?: MissingAsset[]
  ): Promise<PreviewTextureAsset | null> {
    const store = props.context?.assetStore
    if (!store) return null
    let unreadable = false
    for (const candidate of assetPathCandidates(path)) {
      const asset = await store.resolveAsset(candidate).catch(() => null)
      if (!asset) continue
      try {
        await asset.ready
        return asset
      } catch {
        asset.release()
        unreadable = true
      }
    }
    absent?.push(missingTexture(path, unreadable))
    return null
  }

  async function resolveTextureUrl(
    texturePath: string | null,
    absent?: MissingAsset[]
  ): Promise<{
    url: string
    loadedPath: string | null
    asset: PreviewTextureAsset | null
  }> {
    const asset = texturePath ? await loadTexture(texturePath, absent) : null
    return {
      url: asset?.url ?? FALLBACK_TEXTURE,
      loadedPath: asset?.resolvedPath ?? null,
      asset
    }
  }
  return { loadTexture, resolveTextureUrl }
}
export type PreviewTextures = ReturnType<typeof createPreviewTextures>

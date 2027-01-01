import { createEffect, createMemo, onCleanup, untrack } from '@solidjs/signals'
import { viewAssetListener } from '~/shared/preview/assetListener'
import { normalizeAssetPath } from '~/workbench/editor/documentIdentity'
import type { ModelEditPanelProps } from '../controllerTypes'
import { DEFAULT_UV_PX_PER_TEXEL } from '../useModelUvEdit'
import { useModelUvTexture } from '../useModelUvTexture'
import type { ModelEditState } from './state'

const IMAGE = /\.(?:png|jpe?g|tga)$/i

/** The texture behind the UV map: the chosen one, loaded again when its file changes. */
export function createUvTexture(
  props: ModelEditPanelProps,
  {
    selection: { activeGeometry },
    texturePath,
    setTexturePath,
    texturePaths,
    setTexturePaths,
    setUvPxPerTexel
  }: ModelEditState
) {
  /** The file name that a load found for the chosen path. It is loaded already. */
  let loadedPath: string | null = null
  const texture = useModelUvTexture({
    getTexturePath: texturePath,
    texturePaths,
    setTexturePaths,
    setTexturePathQuietly: path => {
      loadedPath = path
      setTexturePath(path)
    }
  })
  onCleanup(texture.dispose)

  async function load(path: string | null) {
    await texture.updateUvTexture(path, props.context)
    // New texture → default zoom keeps large maps readable.
    setUvPxPerTexel(DEFAULT_UV_PX_PER_TEXEL)
  }
  createEffect(
    texturePath,
    path => {
      const isLoaded = path !== null && path === loadedPath
      loadedPath = null
      if (!isLoaded) void untrack(() => load(path))
    },
    { defer: true }
  )

  const onFileChange = viewAssetListener(() => {
    const path = untrack(texturePath)
    if (path) void load(path)
  })
  createEffect(
    texturePath,
    path => {
      if (!path) return
      return untrack(() => props.context?.assetStore?.subscribeAsset([path], onFileChange))
    },
    { defer: true }
  )

  return {
    uvTextureUrl: texture.uvTextureUrl,
    uvTextureSize: texture.uvTextureSize,
    uvTextureError: texture.uvTextureError,
    onUvTextureLoad: texture.onUvTextureLoad,
    /** The size that the UVs measure. */
    textureWidth: createMemo(
      () => activeGeometry()?.description.texture_width ?? texture.uvTextureSize()?.width ?? 16
    ),
    textureHeight: createMemo(
      () => activeGeometry()?.description.texture_height ?? texture.uvTextureSize()?.height ?? 16
    ),
    onPreviewTextureLoaded(asset: { path: string; url: string }) {
      texture.usePreviewTexture(asset, props.context)
    },
    /** The file of the chosen texture. Packs name it without its ending. */
    resolveTextureFilePath(): string | null {
      const path = texturePath()
      if (!path || !/(^|[\\/])textures[\\/]/i.test(path)) return null
      if (IMAGE.test(path)) return path
      const nameOf = (value: string) => normalizeAssetPath(value).replace(IMAGE, '')
      const file = texturePaths().find(other => nameOf(other) === nameOf(path))
      return file && IMAGE.test(file) ? file : `${path}.png`
    }
  }
}
export type UvTexture = ReturnType<typeof createUvTexture>

import { createSignal, untrack } from '@solidjs/signals'
import type { PreviewTextureAsset } from '~/workbench/preview/assetStore'
import type { MissingAsset } from '~/workbench/preview/missingAssets'
import { restingTexturePath } from '../../entityStateSources'
import type { PreviewLookups } from './lookups'
import type { PreviewOwner } from './owner'
import type { PreviewScene } from './scene'
import type { PreviewSubject } from './subject'
import type { PreviewTextures } from './textures'
import type { PreviewHost } from './types'

/** The textures an entity's render controllers draw on the model. */
export function createPreviewLayers(
  { props, viewerSession }: PreviewHost,
  {
    subject: { selectedTexture, setSelectedTexture },
    owner: { textureFiles },
    textures: { resolveTextureUrl },
    lookups: { reportMissing },
    scene: { applyTexture }
  }: {
    subject: PreviewSubject
    owner: PreviewOwner
    textures: PreviewTextures
    lookups: PreviewLookups
    scene: PreviewScene
  }
) {
  /** The texture layers the render controllers draw now, bottom first, and those hidden in Paint. */
  const [textureLayers, writeTextureLayers] = createSignal<string[]>([])
  const [hiddenLayers, setHiddenLayers] = createSignal<ReadonlySet<string>>(new Set())
  /** Assets of the texture layers drawn over the base, held while they are drawn. */
  let layerAssets: PreviewTextureAsset[] = []
  let layerRequest = 0
  function releaseLayerAssets() {
    // A load still in flight is no longer wanted.
    layerRequest++
    for (const asset of layerAssets) asset.release()
    layerAssets = []
    reportMissing('layers', [])
  }

  /**
   * The render controllers' texture layers: the bottom one becomes the
   * selected texture, the others are loaded and drawn over it.
   */
  async function applyTextureLayers(
    references: readonly string[],
    hidden: ReadonlySet<string> = untrack(hiddenLayers)
  ) {
    const request = ++layerRequest
    writeTextureLayers([...references])
    const paths = references.map(reference => restingTexturePath(textureFiles(), reference))
    const base = paths[0]
    const editing = !!props.geometryOverride
    // A preview follows the controller's texture; the studio keeps the artist's and only draws it.
    if (!editing && base && base !== selectedTexture()) setSelectedTexture(base)
    const drawBase = editing && !!base && base !== selectedTexture()
    // Layers the artist hid in Paint are left out; the bottom one is the base texture.
    const absent: MissingAsset[] = []
    const [baseEntry, ...resolved] = await Promise.all([
      drawBase ? resolveTextureUrl(base, absent) : Promise.resolve(null),
      ...paths
        .slice(1)
        .map((path, index) =>
          path && !hidden.has(references[index + 1]!)
            ? resolveTextureUrl(path, absent)
            : Promise.resolve(null)
        )
    ])
    const held = [baseEntry, ...resolved].flatMap(entry => (entry?.asset ? [entry.asset] : []))
    if (request !== layerRequest || !viewerSession.snapshot()) {
      for (const asset of held) asset.release()
      return
    }
    const model = viewerSession.snapshot()?.getModel?.()
    if (baseEntry?.loadedPath && model?.setTexture) {
      await model.setTexture(baseEntry.url)
      drawingGameBase = true
    } else if (drawingGameBase && !drawBase) restoreArtistTexture()
    if (request !== layerRequest) {
      for (const asset of held) asset.release()
      return
    }
    releaseLayerAssets()
    reportMissing('layers', absent)
    layerAssets = held
    viewerSession
      .snapshot()
      ?.setTextureLayers?.(
        resolved.flatMap(entry => (entry && entry.loadedPath ? [entry.url] : []))
      )
  }

  /** Whether the studio draws a render controller's base texture over the artist's. */
  let drawingGameBase = false
  /** Put the texture the artist edits back on the model, after the game view drew another. */
  function restoreArtistTexture() {
    if (!drawingGameBase) return
    drawingGameBase = false
    const current = selectedTexture() ?? props.textureOverride ?? null
    void applyTexture(current, viewerSession.generation()).catch(() => undefined)
  }

  return {
    applyTextureLayers,
    releaseLayerAssets,
    restoreArtistTexture,
    exposed: {
      /** The texture layers drawn now (as the definition names them), bottom first. */
      textureLayers: () => textureLayers(),
      hiddenLayers: () => hiddenLayers(),
      /** Leave a layer out of the drawing (Paint's layer stack); the base layer always draws. */
      setLayerHidden: (reference: string, hidden: boolean) => {
        const next = new Set(hiddenLayers())
        if (hidden) next.add(reference)
        else next.delete(reference)
        setHiddenLayers(next)
        void applyTextureLayers(untrack(textureLayers), next)
      }
    }
  }
}
export type PreviewLayers = ReturnType<typeof createPreviewLayers>

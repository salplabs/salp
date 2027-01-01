import { createMemo, untrack } from '@solidjs/signals'
import type { DisplayFilter } from '@salplabs/editor-texture/sprite'
import { useBiomeTintPreviewState } from '~/features/biome'
import { createBiomeTintPreview } from '~/features/biome/biomeTintPreview'
import {
  isBiomeTintAlbedoPath,
  type BiomeTintColor,
  type BiomeTintLayerSelection
} from '~/features/biome/model/biomeTint'
import { textureCreateTargetForPath } from '~/workbench/creation/textureCreateTarget'
import { isTgaPath } from '~/shared/image/imageCodec'
import type { ImageEditContext } from '~/workbench/preview/previewContext'

const ALL_LAYERS: BiomeTintLayerSelection = { normal: true, colorable: true }

/**
 * Biome tint preview for the studio: which tints apply to this texture (exact
 * material usages, else a simulated category for block albedo textures), the
 * viewer's choice, and a display filter that shows it on the canvas without
 * changing a pixel. Preferences are shared per project and path with every
 * other tint preview.
 */
export function createStudioBiomeTint(options: {
  path(): string
  context(): ImageEditContext | null
  /** Repaint the canvas after the tint or its colors changed. */
  changed(): void
}) {
  const preferences = useBiomeTintPreviewState(options.context, options.path)
  const preview = createBiomeTintPreview({ preferences, loaded: options.changed })
  const blockTexture = createMemo(
    () => textureCreateTargetForPath(options.path(), 'file').mode === 'block'
  )
  const canSimulate = createMemo(() => blockTexture() && isBiomeTintAlbedoPath(options.path()))
  const exact = createMemo(() => preview.biomeTintUsages().length > 0)
  /** TGA block textures keep the tint mask in alpha, so they choose which parts take the tint. */
  const layerControls = createMemo(() => isTgaPath(options.path()))
  const available = createMemo(
    () => blockTexture() && preview.biomeTints().length > 0 && (canSimulate() || exact())
  )

  const filter = createMemo<DisplayFilter | null>(() => {
    const tint = preview.selectedBiomeTint()
    if (!preview.biomeTintEnabled[0]() || !tint) return null
    return tintFilter(
      tint.color,
      layerControls() ? preview.biomeTintLayerSelection[0]() : ALL_LAYERS
    )
  })

  let discovered: string | null = null
  /** Discover the project's biome palettes once the tint panel is opened for a texture. */
  async function refresh(discover = false, path = options.path()) {
    const context = options.context()
    if (discover && discovered === path) return
    if (discover) discovered = path
    await preview.refreshBiomeTints(
      context,
      path,
      () => untrack(options.path) === path && untrack(options.context) === context,
      discovered === path
    )
  }

  return {
    ...preview,
    available,
    exact,
    layerControls,
    filter,
    refresh
  }
}

/**
 * Bedrock's tint: color channels multiply by the biome color. Opaque pixels
 * are the "normal" layer; translucent ones are the colorable mask, tinted by
 * their alpha.
 */
export function tintFilter(color: BiomeTintColor, layers: BiomeTintLayerSelection): DisplayFilter {
  const red = color.r / 255
  const green = color.g / 255
  const blue = color.b / 255
  return pixels => {
    for (let index = 0; index < pixels.length; index++) {
      const pixel = pixels[index]!
      const alpha = pixel >>> 24
      if (alpha === 0) continue
      const colorable = alpha < 255
      if (!(colorable ? layers.colorable : layers.normal)) continue
      const mask = colorable ? alpha / 255 : 1
      const r = Math.round((pixel & 0xff) * (1 - mask + red * mask))
      const g = Math.round(((pixel >>> 8) & 0xff) * (1 - mask + green * mask))
      const b = Math.round(((pixel >>> 16) & 0xff) * (1 - mask + blue * mask))
      pixels[index] =
        ((alpha << 24) | (Math.min(255, b) << 16) | (Math.min(255, g) << 8) | Math.min(255, r)) >>>
        0
    }
  }
}

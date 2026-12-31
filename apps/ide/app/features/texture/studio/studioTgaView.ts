import { createMemo, createSignal, untrack } from '@solidjs/signals'
import {
  applyTgaViewMode,
  fitTgaPaintColor,
  isTgaViewMode,
  tgaPaintAlphaRange,
  type TgaViewMode
} from '@salplabs/editor-texture'
import type { DisplayFilter, PackedColor } from '@salplabs/editor-texture/sprite'
import { isTgaPath } from '~/shared/image/imageCodec'

/**
 * Which layer of a Bedrock colorable TGA the studio shows: the opaque normal
 * pixels, the partial-alpha colorable mask, or all of it. The view changes
 * what the canvas shows, never the pixels, and keeps paint colors on the
 * shown layer. `mode` is null for textures that are not colorable TGAs.
 */
export function createStudioTgaView(options: {
  path(): string
  /** Texture-set maps (MER, normals) keep other data in alpha, not a colorable mask. */
  inTextureSet?(): boolean
  /** The view this tab showed last; Normal when there is none. */
  initial?: TgaViewMode
}) {
  const [chosen, setChosen] = createSignal<TgaViewMode>(options.initial ?? 'normal')
  const colorable = () => isTgaPath(options.path()) && !options.inTextureSet?.()
  const mode = createMemo<TgaViewMode | null>(() => (colorable() ? chosen() : null))
  const filter = createMemo<DisplayFilter | null>(() => {
    const current = mode()
    return current ? pixels => applyTgaViewMode(pixels, current) : null
  })
  /** Paint opacity in percent the color picker allows on the shown layer. */
  const opacityRange = createMemo(() => {
    const { min, max } = tgaPaintAlphaRange(mode() ?? 'all')
    return { min: Math.ceil((min / 255) * 100), max: Math.floor((max / 255) * 100) }
  })

  return {
    mode,
    filter,
    opacityRange,
    /** Show `next`; returns the layer now shown (null when the texture is not a colorable TGA). */
    setMode(next: TgaViewMode): TgaViewMode | null {
      setChosen(next)
      // Signals publish after settling, so answer from the inputs.
      return untrack(colorable) ? next : null
    },
    /** `color` with an alpha that paints on the shown layer (or on `shown`). */
    fit(color: PackedColor, shown: TgaViewMode | null = untrack(mode)): PackedColor {
      return shown ? fitTgaPaintColor(color, shown) : color >>> 0
    },
    /**
     * What a blending brush leaves on a pixel. On one layer, alpha is layer
     * data, not coverage: the brush writes its fitted color as is, so a
     * hidden pixel underneath never mixes in and the mask keeps the chosen
     * strength. All and plain textures keep the blend.
     */
    paint(blended: PackedColor, color: PackedColor): PackedColor {
      const shown = untrack(mode)
      return shown && shown !== 'all' ? fitTgaPaintColor(color, shown) : blended
    }
  }
}

/** The TGA layer a texture tab showed last, from its saved view state. */
export function storedTgaView(viewState: Record<string, unknown> | null | undefined) {
  const view = viewState?.textureView as { tgaView?: unknown } | undefined
  return isTgaViewMode(view?.tgaView) ? view.tgaView : undefined
}

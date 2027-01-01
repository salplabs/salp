import {
  adjustPackedPixels,
  compileAdjustments,
  getTextureClipboard,
  hasTextureClipboard,
  setTextureClipboard,
  type PixelRect,
  type TextureAdjustments
} from '@salplabs/editor-texture'
import {
  getCel,
  pixelView,
  Selection,
  type Gesture,
  type PixelEdit,
  type SpriteChange,
  type SpriteDocument
} from '@salplabs/editor-texture/sprite'

type ImageCommandHost = {
  document(): SpriteDocument | null
  layerId(): string
  frameId(): string
  selection(): Selection | null
  setSelection(selection: Selection | null): void
  committed(change: SpriteChange | null): void
  /** Show pixels of an open preview without committing them. */
  preview(dirty: PixelRect): void
}

/** Where a resize keeps the existing pixels: 0 = left/top, 0.5 = centre, 1 = right/bottom. */
export type ResizeAnchorPoint = { x: 0 | 0.5 | 1; y: 0 | 0.5 | 1 }

export const NO_ADJUSTMENTS: TextureAdjustments = {
  hue: 0,
  saturation: 0,
  brightness: 0,
  contrast: 0
}

/**
 * Image-level commands of the studio: clipboard, canvas size and color
 * filters. Each is one gesture, so one undo step; a color filter previews
 * live inside its gesture until it is applied or cancelled.
 */
export function createStudioImageCommands(host: ImageCommandHost) {
  let adjusting: {
    gesture: Gesture
    edit: PixelEdit
    area: PixelRect
    mask: Selection | null
    source: Uint32Array
    /** Reused by every preview, so dragging a slider allocates nothing per pixel. */
    adjusted: Uint32Array
  } | null = null

  /** The selection's bounds, or the whole canvas. */
  function area(): PixelRect | null {
    const document = host.document()
    if (!document) return null
    const { width, height } = document.sprite
    return host.selection()?.bounds ?? { x: 0, y: 0, width, height }
  }

  function copy(): boolean {
    const document = host.document()
    const rect = area()
    if (!document || !rect) return false
    const image = getCel(document.sprite, host.layerId(), host.frameId())?.image
    const pixels = image ? image.readPixels(rect) : new Uint32Array(rect.width * rect.height)
    const mask = host.selection()
    if (mask)
      for (let y = 0; y < rect.height; y++)
        for (let x = 0; x < rect.width; x++)
          if (!mask.contains(rect.x + x, rect.y + y)) pixels[y * rect.width + x] = 0
    setTextureClipboard({
      width: rect.width,
      height: rect.height,
      pixels: new Uint8ClampedArray(pixels.buffer)
    })
    return true
  }

  function clear(label: string) {
    const document = host.document()
    const selected = host.selection()
    if (!document || !selected) return
    const gesture = document.begin(label)
    const pixels = gesture.pixels(host.layerId(), host.frameId())
    if (!pixels) return gesture.cancel()
    const { bounds } = selected
    for (let y = bounds.y; y < bounds.y + bounds.height; y++)
      for (let x = bounds.x; x < bounds.x + bounds.width; x++)
        if (selected.contains(x, y)) pixels.set(x, y, 0)
    host.committed(gesture.commit())
  }

  /**
   * Paste at the selection's corner (or the canvas corner) on the active
   * layer and select what was pasted, so the move tool can carry it.
   */
  function paste(): boolean {
    const document = host.document()
    const clip = getTextureClipboard()
    if (!document || !clip) return false
    const at = host.selection()?.bounds ?? { x: 0, y: 0 }
    const gesture = document.begin('Paste')
    const pixels = gesture.pixels(host.layerId(), host.frameId())
    if (!pixels) {
      gesture.cancel()
      return false
    }
    const source = pixelView(clip.pixels)
    const mask = new Uint8Array(document.sprite.width * document.sprite.height)
    for (let y = 0; y < clip.height; y++)
      for (let x = 0; x < clip.width; x++) {
        const color = source[y * clip.width + x]!
        const tx = at.x + x
        const ty = at.y + y
        if (color >>> 24 === 0 || tx >= pixels.width || ty >= pixels.height) continue
        pixels.set(tx, ty, color)
        mask[ty * pixels.width + tx] = 1
      }
    host.committed(gesture.commit())
    host.setSelection(Selection.fromMask(pixels.width, pixels.height, mask))
    return true
  }

  function beginAdjust(): boolean {
    cancelAdjust()
    const document = host.document()
    const rect = area()
    if (!document || !rect) return false
    const gesture = document.begin('Color filter')
    const edit = gesture.pixels(host.layerId(), host.frameId())
    if (!edit) {
      gesture.cancel()
      return false
    }
    const image = getCel(document.sprite, host.layerId(), host.frameId())!.image
    const source = image.readPixels(rect)
    adjusting = {
      gesture,
      edit,
      area: rect,
      mask: host.selection(),
      source,
      adjusted: new Uint32Array(source.length)
    }
    return true
  }

  function previewAdjust(adjustments: TextureAdjustments) {
    if (!adjusting) return
    const { edit, area: rect, mask, source, adjusted } = adjusting
    const compiled = compileAdjustments(adjustments)
    adjustPackedPixels(source, adjusted, edit.width, rect, mask?.mask ?? null, compiled)
    edit.writePixels(rect, adjusted)
    host.preview(rect)
  }

  function applyAdjust() {
    if (!adjusting) return
    const { gesture } = adjusting
    adjusting = null
    host.committed(gesture.commit())
  }

  function cancelAdjust() {
    if (!adjusting) return
    const { gesture, area: rect } = adjusting
    adjusting = null
    gesture.cancel()
    host.preview(rect)
  }

  return {
    copy,
    cut() {
      if (copy()) clear('Cut')
    },
    paste,
    canPaste: hasTextureClipboard,
    clear,
    beginAdjust,
    previewAdjust,
    applyAdjust,
    cancelAdjust,
    get adjusting() {
      return adjusting !== null
    }
  }
}

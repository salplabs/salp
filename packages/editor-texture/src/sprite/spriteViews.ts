import { unionPixelRect, type PixelRect } from '../pixelRegion'
import { getCel, type Layer } from './sprite'
import type { SpriteChange } from './spriteDocument'

/** undefined replaces the frame, null leaves pixels alone. Each view drains its own edits. */
type Damage = PixelRect | null | undefined

function merge(a: Damage, b: Damage): Damage {
  if (a === undefined || b === undefined) return undefined
  if (!a || !b) return a ?? b
  return unionPixelRect(a, b)
}

export function changeBounds(change: SpriteChange): Damage {
  if (change.structure) return undefined
  let dirty: PixelRect | null = null
  for (const { bounds } of change.pixels) dirty = dirty ? unionPixelRect(dirty, bounds) : bounds
  return dirty
}

/** Canvases follow the gesture. Thumbnails follow committed cels, including linked frames. */
export class SpriteViews {
  private readonly views = new Set<(dirty: Damage, change?: SpriteChange) => void>()
  private readonly thumbs = new Set<(dirty: Damage, change?: SpriteChange) => void>()

  open(thumbnail = false) {
    const group = thumbnail ? this.thumbs : this.views
    let pending: Damage
    let frame: string | undefined
    let layer: Layer | undefined
    function invalidate(dirty: Damage, change?: SpriteChange) {
      if (pending === undefined) return
      const id = frame
      if (thumbnail && id && change && !change.structure) {
        for (const { image, bounds } of change.pixels) {
          if (
            layer
              ? getCel(change.sprite, layer.id, id)?.image === image
              : change.sprite.layers.some(
                  l =>
                    l.visible &&
                    l.kind !== 'reference' &&
                    getCel(change.sprite, l.id, id)?.image === image
                )
          )
            pending = merge(pending, bounds)
        }
      } else pending = merge(pending, dirty)
    }
    group.add(invalidate)
    return {
      take(frameId: string, onlyLayer?: Layer): Damage {
        const dirty = frame === frameId && layer === onlyLayer ? pending : undefined
        frame = frameId
        layer = onlyLayer
        pending = null
        return dirty
      },
      dispose() {
        group.delete(invalidate)
      }
    }
  }

  redraw(dirty: Damage) {
    for (const invalidate of this.views) invalidate(dirty)
  }

  publish(dirty: Damage, change?: SpriteChange) {
    for (const invalidate of this.thumbs) invalidate(dirty, change)
  }
}

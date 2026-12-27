import type { PackedColor } from './packedColor'
import { TiledImage, translateImage } from './tiledImage'
import { compositeLayers } from './composite'
import {
  celKey,
  findLayer,
  frameIndex,
  getCel,
  type Cel,
  type Frame,
  type Layer,
  type LayerKind,
  type Sprite,
  type Tag
} from './sprite'

/** One layer, one frame per image; `images` default to one empty frame. */
export function createSprite(
  width: number,
  height: number,
  images: readonly TiledImage[] = [],
  palette: readonly PackedColor[] = []
): Sprite {
  const layer = newLayer('l1', 'Layer 1')
  const count = Math.max(1, images.length)
  const frames: Frame[] = []
  const cels = new Map<string, Cel>()
  for (let index = 0; index < count; index++) {
    const frame = { id: `f${index + 1}` }
    frames.push(frame)
    const image = images[index]
    if (image) {
      if (image.width !== width || image.height !== height)
        throw new RangeError(
          `Frame ${index} is ${image.width}×${image.height}, not ${width}×${height}`
        )
      cels.set(celKey(layer.id, frame.id), { image })
    }
  }
  return { width, height, layers: [layer], frames, cels, tags: [], palette, nextId: count + 2 }
}

function newLayer(id: string, name: string, kind: LayerKind = 'pixel'): Layer {
  return { id, name, kind, visible: true, locked: false, opacity: 255, blend: 'normal' }
}

export type LayerProps = Partial<
  Pick<Layer, 'name' | 'kind' | 'visible' | 'locked' | 'opacity' | 'blend'>
>

type ResizeAnchor = Readonly<{
  /** 0 = left/top, 0.5 = centre, 1 = right/bottom. */
  x: number
  y: number
}>

export type SpriteEdit =
  | { kind: 'addLayer'; index?: number; name?: string; layerKind?: LayerKind }
  | { kind: 'removeLayer'; layerId: string }
  | { kind: 'moveLayer'; layerId: string; index: number }
  | { kind: 'updateLayer'; layerId: string; props: LayerProps }
  | { kind: 'duplicateLayer'; layerId: string }
  | { kind: 'mergeDown'; layerId: string }
  | { kind: 'addFrame'; index?: number; copyFrom?: string; linked?: boolean }
  | { kind: 'removeFrame'; frameId: string }
  | { kind: 'moveFrame'; frameId: string; index: number }
  | { kind: 'setCel'; layerId: string; frameId: string; image: TiledImage | null }
  | { kind: 'unlinkCel'; layerId: string; frameId: string }
  | { kind: 'resizeCanvas'; width: number; height: number; anchor: ResizeAnchor }
  /** Rotate every cel clockwise by quarter turns. */
  | { kind: 'rotate'; turns: 1 | 2 | 3 }
  | { kind: 'setTags'; tags: readonly Tag[] }

/**
 * Apply one structural edit. Returns the new sprite, or `null` when the edit
 * does not apply (unknown id, last layer or frame, no-op), so callers can tell
 * a refused edit from a successful one, as `applyParticleEffectEdit` does.
 */
export function applySpriteEdit(sprite: Sprite, edit: SpriteEdit): Sprite | null {
  switch (edit.kind) {
    case 'addLayer': {
      const id = `l${sprite.nextId}`
      const layers = sprite.layers.slice()
      const index = clampIndex(edit.index ?? layers.length, layers.length)
      const name = edit.name ?? uniqueName(sprite.layers, `Layer ${layers.length + 1}`)
      layers.splice(index, 0, newLayer(id, name, edit.layerKind))
      return { ...sprite, layers, nextId: sprite.nextId + 1 }
    }
    case 'removeLayer': {
      if (sprite.layers.length <= 1 || !findLayer(sprite, edit.layerId)) return null
      return {
        ...sprite,
        layers: sprite.layers.filter(layer => layer.id !== edit.layerId),
        cels: withoutCels(sprite.cels, key => key.startsWith(`${edit.layerId}/`))
      }
    }
    case 'moveLayer': {
      return moveById(sprite.layers, edit.layerId, edit.index, layers => ({ ...sprite, layers }))
    }
    case 'updateLayer': {
      const layer = findLayer(sprite, edit.layerId)
      if (!layer) return null
      const props = { ...edit.props }
      if (props.opacity !== undefined) props.opacity = clampByte(props.opacity)
      if (props.name !== undefined && !props.name.trim()) return null
      const next = { ...layer, ...props }
      if (Object.keys(props).every(key => next[key as keyof Layer] === layer[key as keyof Layer]))
        return null
      return {
        ...sprite,
        layers: sprite.layers.map(candidate => (candidate === layer ? next : candidate))
      }
    }
    case 'duplicateLayer': {
      const index = sprite.layers.findIndex(layer => layer.id === edit.layerId)
      if (index < 0) return null
      const source = sprite.layers[index]!
      const id = `l${sprite.nextId}`
      const layers = sprite.layers.slice()
      layers.splice(index + 1, 0, {
        ...source,
        id,
        name: uniqueName(sprite.layers, `${source.name} copy`)
      })
      const cels = new Map(sprite.cels)
      // Each copy is independent of the original but shares its tiles until painted.
      const copies = new Map<TiledImage, TiledImage>()
      for (const frame of sprite.frames) {
        const cel = getCel(sprite, source.id, frame.id)
        if (!cel) continue
        let image = copies.get(cel.image)
        if (!image) copies.set(cel.image, (image = cel.image.clone()))
        cels.set(celKey(id, frame.id), { image })
      }
      return { ...sprite, layers, cels, nextId: sprite.nextId + 1 }
    }
    case 'mergeDown': {
      const index = sprite.layers.findIndex(layer => layer.id === edit.layerId)
      if (index <= 0) return null
      const top = sprite.layers[index]!
      const bottom = sprite.layers[index - 1]!
      // A hidden layer is not what the artist sees, so it is never merged in.
      if (
        !top.visible ||
        !bottom.visible ||
        bottom.opacity === 0 ||
        top.kind !== 'pixel' ||
        bottom.kind !== 'pixel'
      )
        return null
      const cels = new Map(sprite.cels)
      for (const frame of sprite.frames) {
        cels.delete(celKey(top.id, frame.id))
        const merged = compositeLayers(sprite, frame.id, [
          { ...bottom, opacity: 255, blend: 'normal' },
          top
        ])
        const image = TiledImage.fromRgba(
          sprite.width,
          sprite.height,
          new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
        )
        if (image.tiles.some(tile => tile !== null))
          cels.set(celKey(bottom.id, frame.id), { image })
        else cels.delete(celKey(bottom.id, frame.id))
      }
      // The bottom layer's own opacity and blend now apply to the merged pixels.
      return { ...sprite, layers: sprite.layers.filter(layer => layer !== top), cels }
    }
    case 'addFrame': {
      const id = `f${sprite.nextId}`
      const frames = sprite.frames.slice()
      const index = clampIndex(edit.index ?? frames.length, frames.length)
      frames.splice(index, 0, { id })
      const cels = new Map(sprite.cels)
      if (edit.copyFrom !== undefined) {
        if (frameIndex(sprite, edit.copyFrom) < 0) return null
        for (const layer of sprite.layers) {
          const cel = getCel(sprite, layer.id, edit.copyFrom)
          if (cel) cels.set(celKey(layer.id, id), edit.linked ? cel : { image: cel.image.clone() })
        }
      }
      return {
        ...sprite,
        frames,
        cels,
        tags: shiftTags(sprite.tags, index, 1),
        nextId: sprite.nextId + 1
      }
    }
    case 'removeFrame': {
      const index = frameIndex(sprite, edit.frameId)
      if (index < 0 || sprite.frames.length <= 1) return null
      return {
        ...sprite,
        frames: sprite.frames.filter(frame => frame.id !== edit.frameId),
        cels: withoutCels(sprite.cels, key => key.endsWith(`/${edit.frameId}`)),
        tags: shiftTags(sprite.tags, index, -1)
      }
    }
    case 'moveFrame': {
      return moveById(sprite.frames, edit.frameId, edit.index, frames => ({ ...sprite, frames }))
    }
    case 'setCel': {
      if (!findLayer(sprite, edit.layerId) || frameIndex(sprite, edit.frameId) < 0) return null
      const key = celKey(edit.layerId, edit.frameId)
      const cels = new Map(sprite.cels)
      if (edit.image) {
        if (edit.image.width !== sprite.width || edit.image.height !== sprite.height) return null
        if (cels.get(key)?.image === edit.image) return null
        cels.set(key, { image: edit.image })
      } else if (!cels.delete(key)) return null
      return { ...sprite, cels }
    }
    case 'unlinkCel': {
      const cel = getCel(sprite, edit.layerId, edit.frameId)
      if (!cel) return null
      const linked = [...sprite.cels.values()].filter(other => other.image === cel.image).length > 1
      if (!linked) return null
      const cels = new Map(sprite.cels)
      cels.set(celKey(edit.layerId, edit.frameId), { image: cel.image.clone() })
      return { ...sprite, cels }
    }
    case 'resizeCanvas': {
      const { width, height } = edit
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
        return null
      if (width === sprite.width && height === sprite.height) return null
      const dx = resizeOffset(width, sprite.width, edit.anchor.x)
      const dy = resizeOffset(height, sprite.height, edit.anchor.y)
      const moved = new Map<TiledImage, TiledImage>()
      const cels = new Map<string, Cel>()
      for (const [key, cel] of sprite.cels) {
        let image = moved.get(cel.image)
        if (!image) moved.set(cel.image, (image = translateImage(cel.image, width, height, dx, dy)))
        cels.set(key, { image })
      }
      return { ...sprite, width, height, cels }
    }
    case 'rotate': {
      const swap = edit.turns % 2 === 1
      const width = swap ? sprite.height : sprite.width
      const height = swap ? sprite.width : sprite.height
      const rotated = new Map<TiledImage, TiledImage>()
      const cels = new Map<string, Cel>()
      for (const [key, cel] of sprite.cels) {
        let image = rotated.get(cel.image)
        if (!image) rotated.set(cel.image, (image = rotateImage(cel.image, edit.turns)))
        cels.set(key, { image })
      }
      return { ...sprite, width, height, cels }
    }
    case 'setTags': {
      const count = sprite.frames.length
      const valid = edit.tags.every(
        tag => tag.name.trim() && tag.from >= 0 && tag.to >= tag.from && tag.to < count
      )
      return valid ? { ...sprite, tags: edit.tags.slice() } : null
    }
  }
}

function rotateImage(image: TiledImage, turns: 1 | 2 | 3): TiledImage {
  const { width, height } = image
  const source = image.readPixels()
  const outWidth = turns % 2 ? height : width
  const outHeight = turns % 2 ? width : height
  const out = new Uint32Array(outWidth * outHeight)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [tx, ty] =
        turns === 1
          ? [height - 1 - y, x]
          : turns === 2
            ? [width - 1 - x, height - 1 - y]
            : [y, width - 1 - x]
      out[ty * outWidth + tx] = source[y * width + x]!
    }
  return TiledImage.fromRgba(outWidth, outHeight, new Uint8Array(out.buffer))
}

function clampIndex(index: number, length: number): number {
  return Math.max(0, Math.min(length, Math.floor(index)))
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function uniqueName(layers: readonly Layer[], base: string): string {
  const names = new Set(layers.map(layer => layer.name))
  if (!names.has(base)) return base
  for (let suffix = 2; ; suffix++) if (!names.has(`${base} ${suffix}`)) return `${base} ${suffix}`
}

function withoutCels(cels: ReadonlyMap<string, Cel>, drop: (key: string) => boolean) {
  const next = new Map<string, Cel>()
  for (const [key, cel] of cels) if (!drop(key)) next.set(key, cel)
  return next
}

function moveById<T extends { id: string }>(
  items: readonly T[],
  id: string,
  target: number,
  build: (items: T[]) => Sprite
): Sprite | null {
  const from = items.findIndex(item => item.id === id)
  if (from < 0) return null
  const to = clampIndex(target, items.length - 1)
  if (from === to) return null
  const next = items.slice()
  next.splice(to, 0, ...next.splice(from, 1))
  return build(next)
}

/** Keep tags on the same frames when one is inserted (`delta` 1) or removed (−1) at `index`. */
function shiftTags(tags: readonly Tag[], index: number, delta: 1 | -1): readonly Tag[] {
  if (!tags.length) return tags
  const result: Tag[] = []
  for (const tag of tags) {
    let { from, to } = tag
    if (delta > 0) {
      if (from >= index) from++
      if (to >= index) to++
    } else {
      if (from > index) from--
      if (to >= index) to--
      if (to < from) continue
    }
    result.push({ ...tag, from, to })
  }
  return result
}

/**
 * Where old content lands along one axis of a canvas resize. Rounds down, like
 * `resizeCanvasImageData`, so a texture set's maps stay aligned.
 */
export function resizeOffset(target: number, size: number, anchor: number): number {
  return Math.floor((target - size) * anchor)
}

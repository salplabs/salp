import type { BlendMode, PackedColor } from './packedColor'
import type { TiledImage } from './tiledImage'

/**
 * `pixel` layers are painted and saved. `reference` layers are traced over and
 * never saved, exported or composited into previews.
 */
export type LayerKind = 'pixel' | 'reference'

export type Layer = Readonly<{
  id: string
  name: string
  kind: LayerKind
  visible: boolean
  locked: boolean
  /** 0–255. */
  opacity: number
  blend: BlendMode
}>

/** A frame is a flipbook slot; its order is the strip order. */
export type Frame = Readonly<{ id: string }>

/**
 * A layer's pixels in one frame, always the sprite's size. Two cels sharing one
 * image are linked: painting one paints both.
 */
export type Cel = Readonly<{ image: TiledImage }>

type TagDirection = 'forward' | 'reverse' | 'pingpong'

/** A named frame range, inclusive, by frame index. */
export type Tag = Readonly<{ name: string; from: number; to: number; direction: TagDirection }>

/**
 * The studio's document: layers (bottom to top) × frames, with a cel where a
 * layer has pixels in a frame. Structure is immutable and replaced by
 * {@link applySpriteEdit}; pixels change only through a `PixelEdit` on a cel's
 * image. Old sprites share everything unchanged with new ones, so history
 * keeps whole sprites cheaply.
 */
export type Sprite = Readonly<{
  width: number
  height: number
  layers: readonly Layer[]
  frames: readonly Frame[]
  cels: ReadonlyMap<string, Cel>
  tags: readonly Tag[]
  palette: readonly PackedColor[]
  /** Next id suffix, so edits stay pure functions. */
  nextId: number
}>

export function celKey(layerId: string, frameId: string): string {
  return `${layerId}/${frameId}`
}

export function getCel(sprite: Sprite, layerId: string, frameId: string): Cel | undefined {
  return sprite.cels.get(celKey(layerId, frameId))
}

export function findLayer(sprite: Sprite, layerId: string): Layer | undefined {
  return sprite.layers.find(layer => layer.id === layerId)
}

export function frameIndex(sprite: Sprite, frameId: string): number {
  return sprite.frames.findIndex(frame => frame.id === frameId)
}

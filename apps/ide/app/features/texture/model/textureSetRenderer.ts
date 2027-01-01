import type { PixelRect } from '@salplabs/editor-texture'
import { StudioDelta, textureEdit, type EditedImage } from './texturePixels'
import { openMaterial, type MaterialPass, type Pixels } from '@salplabs/pyrosome/material'
import { frameLoop, orbit } from '@salplabs/pyrosome/orbit'
import { parseBedrockHexColorOrDefault } from '@salplabs/particle-renderer/core'
export type TextureUniform =
  | number
  | [number, number, number]
  | [number, number, number, number]
  | string

type TextureLayer = {
  imageData?: Pixels | StudioDelta | null
  uniform?: TextureUniform | null
}

export type TextureSetInput = {
  /** All animated maps are matching vertical strips of square frames. */
  frame?: number
  color?: TextureLayer | null
  color_unlit?: TextureLayer | null
  normal?: TextureLayer | null
  heightmap?: TextureLayer | null
  metalness?: TextureLayer | null
  emissive?: TextureLayer | null
  roughness?: TextureLayer | null
  mer?: TextureLayer | null
  mers?: TextureLayer | null
}

/** Where the camera orbits: the point it looks at, its angles and its distance. */
export type MaterialOrbit = ReturnType<typeof orbit>['state']

type TextureSetRendererOptions = {
  /** Look from here instead of fitting the material. */
  orbit?: MaterialOrbit
  onError?: (error: unknown) => void
  maxSegments?: number
  maxPixelRatio?: number
  heightScale?: number
  boxThickness?: number
  lightIntensity?: number
  /** Disable height relief for texture-backed objects where Bedrock disallows it. */
  heightmapEnabled?: boolean
}

export type TextureSetRenderer = {
  readonly orbit: MaterialOrbit
  update(input: TextureSetInput): void
  setFrame(index: number): void
  setLighting(intensity: number): void
  resize(): void
  render(): void
  dispose(): void
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Number.isFinite(value) ? value : 0))
}

function normalizeBedrockByte(value: number): number {
  return clampByte(value) / 255
}

type DecodeUniformOptions = {
  /** Decode a two-digit Bedrock hex value used by a single-channel layer. */
  singleChannel?: boolean
}

/** Decode Bedrock uniforms into normalized shader values. Numeric values are bytes. */
export function decodeUniform(
  value: TextureUniform | null | undefined,
  fallback: [number, number, number, number],
  options: DecodeUniformOptions = {}
): [number, number, number, number] {
  if (typeof value === 'number') {
    const channel = normalizeBedrockByte(value)
    return [channel, channel, channel, 1]
  }
  if (Array.isArray(value)) {
    return [
      normalizeBedrockByte(value[0] ?? fallback[0] * 255),
      normalizeBedrockByte(value[1] ?? fallback[1] * 255),
      normalizeBedrockByte(value[2] ?? fallback[2] * 255),
      normalizeBedrockByte(value[3] ?? fallback[3] * 255)
    ]
  }
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (!text.startsWith('#')) return fallback
  const hex = text.slice(1)
  if (options.singleChannel && hex.length === 2 && /^[0-9a-f]+$/i.test(hex)) {
    const channel = normalizeBedrockByte(Number.parseInt(hex, 16))
    return [channel, channel, channel, 1]
  }
  return parseBedrockHexColorOrDefault(text, fallback)
}

export function displacementSegments(
  width: number,
  height: number,
  maxSegments = 128
): { x: number; y: number } {
  const longest = Math.max(1, Math.max(width, height))
  const scale = Math.min(1, maxSegments / longest)
  return {
    x: Math.max(1, Math.min(maxSegments, Math.round(width * scale))),
    y: Math.max(1, Math.min(maxSegments, Math.round(height * scale)))
  }
}

// One row per sampled layer. Color and packed material alternatives share
// slots, so a change of source does not require a different pipeline.
const defaults: [number, number, number, number][] = [
  [1, 1, 1, 1],
  [0.5, 0.5, 1, 1],
  [0.5, 0.5, 0.5, 1],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
  [0, 0, 0, 1],
  [1, 1, 1, 1]
]
const single = { singleChannel: true }
export function createTextureSetRenderer(
  canvas: HTMLCanvasElement,
  options: TextureSetRendererOptions = {}
): TextureSetRenderer {
  const params = new Float32Array(52)
  const layers: (TextureLayer | null | undefined)[] = Array(7)
  const uploaded: (Pixels | StudioDelta | null)[] = Array(7).fill(null)
  const maxSegments = options.maxSegments ?? 128
  const maxRatio = options.maxPixelRatio ?? 2
  params[15] = options.lightIntensity ?? 1.35
  params[17] = options.boxThickness ?? 0.04
  params[22] = options.heightScale ?? 0.16
  let pass: MaterialPass | undefined,
    disposed = false,
    fitted = false
  let slot = -1,
    uploadedSlot = -1
  let cssWidth = canvas.width,
    cssHeight = canvas.height
  const frames = frameLoop(draw)
  const controls = orbit(canvas, invalidate)
  function invalidate() {
    if (pass && fitted) frames.request()
  }
  function resize() {
    if (disposed) return
    cssWidth = canvas.clientWidth || cssWidth
    cssHeight = canvas.clientHeight || cssHeight
    const ratio = Math.min(window.devicePixelRatio || 1, maxRatio)
    const w = Math.max(1, Math.floor(cssWidth * ratio)),
      h = Math.max(1, Math.floor(cssHeight * ratio))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
      render()
    }
  }
  function update(input: TextureSetInput) {
    if (disposed) return
    slot = input.frame ?? -1
    layers[0] = input.color ?? input.color_unlit
    layers[1] = input.normal
    layers[2] = options.heightmapEnabled === false ? null : input.heightmap
    layers[3] = input.mers ?? input.mer
    layers[4] = layers[3] ? null : input.metalness
    layers[5] = layers[3] ? null : input.emissive
    layers[6] = layers[3] ? null : input.roughness
    const image = layers[0]?.imageData ?? layers[1]?.imageData ?? layers[2]?.imageData
    const w = image?.width ?? 1,
      h = slot >= 0 ? w : (image?.height ?? 1)
    params[16] = w / h
    if (!fitted) {
      if (options.orbit) controls.follow({ state: options.orbit })
      else controls.fit(w / h)
      fitted = true
    }
    // Flat surfaces need only a single quad even for a 4K albedo.
    const relief = layers[2]?.imageData
    if (relief) {
      const grid = displacementSegments(w, h, maxSegments)
      params[18] = grid.x
      params[19] = grid.y
    } else params[18] = params[19] = 1
    params[20] = 1 / w
    params[21] = 1 / h
    let mask = !input.color && input.color_unlit ? 128 : 0
    if (layers[3]) mask |= 512
    if (input.mers) mask |= 1024
    for (let i = 0; i < 7; i++) {
      const layer = layers[i]
      if (layer?.imageData) mask |= 1 << i
      else
        params.set(
          decodeUniform(layer?.uniform, defaults[i]!, i === 2 || i >= 4 ? single : undefined),
          24 + i * 4
        )
    }
    if (layers[1]?.imageData || (layers[1]?.uniform != null && params[31]! > 0)) mask |= 256
    params[23] = mask
    invalidate()
  }
  function render() {
    if (pass && fitted) frames.drawImmediately()
  }
  function patch(index: number, image: Pixels, rect: PixelRect) {
    // Damage is in strip coordinates, but the GPU holds one square slot.
    const start = slot < 0 ? 0 : slot * image.width
    const top = Math.max(0, rect.y - start)
    const bottom = Math.min(slot < 0 ? image.height : image.width, rect.y + rect.height - start)
    if (bottom > top)
      pass!.upload(index, image, slot, { left: rect.x, top, right: rect.x + rect.width, bottom })
  }
  function draw(seconds: number) {
    if (!pass) return false
    for (let i = 0; i < 7; i++) {
      const image = layers[i]?.imageData ?? null,
        old = uploaded[i]
      const sameSlot = slot === uploadedSlot
      if (image === old && (!image || sameSlot)) continue
      const pixels = image instanceof StudioDelta ? image.readPixels() : image
      if (sameSlot && old && image && old.width === image.width && old.height === image.height) {
        if (image instanceof StudioDelta) {
          // A frame can consume several queued gestures. Prove the ancestry
          // before uploading, then read all rectangles from the final cursor.
          let base: Pixels | StudioDelta = image
          while (base instanceof StudioDelta && base !== old && base.previous) {
            base = base.previous instanceof StudioDelta ? base.previous : base.previous.imageData
          }
          if (base === old) {
            let step: StudioDelta | undefined = image
            while (step && step !== old) {
              for (const { rect } of step.regions) patch(i, pixels!, rect)
              step = step.previous instanceof StudioDelta ? step.previous : undefined
            }
            uploaded[i] = image
            continue
          }
        } else if (!(old instanceof StudioDelta)) {
          if (old.data === image.data) continue
          const edit = (image as EditedImage)[textureEdit]
          if (edit?.base.deref() === old.data) {
            if (edit.rect) patch(i, image, edit.rect)
            uploaded[i] = image
            continue
          }
        }
      }
      if (slot < 0) pass.upload(i, pixels)
      else pass.upload(i, pixels, slot)
      uploaded[i] = image
    }
    uploadedSlot = slot
    const moving = controls.write(params, seconds)
    pass.draw(params)
    return moving
  }
  function setFrame(index: number) {
    if (index === slot || slot < 0 || disposed) return
    slot = index
    invalidate()
  }
  function setLighting(value: number) {
    params[15] = Math.max(0.05, Math.min(3, Number.isFinite(value) ? value : 1.35))
    invalidate()
  }
  function dispose() {
    if (disposed) return
    disposed = true
    frames.dispose()
    controls.dispose()
    pass?.dispose()
    pass = undefined
    uploaded.fill(null)
    layers.fill(null)
  }
  function fail(error: unknown) {
    if (disposed) return
    dispose()
    options.onError?.(error)
  }
  resize()
  void openMaterial(canvas, () => fail(new Error('Material graphics device lost.'))).then(next => {
    if (disposed) return next.dispose()
    pass = next
    invalidate()
  }, fail)
  return { orbit: controls.state, update, setFrame, setLighting, render, resize, dispose }
}

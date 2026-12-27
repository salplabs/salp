import { BLEND_MODES, pixelView, type BlendMode } from './packedColor'
import {
  celKey,
  type Cel,
  type Frame,
  type Layer,
  type LayerKind,
  type Sprite,
  type Tag
} from './sprite'
import { spriteToStrip } from './flipbookStrip'
import { TILE_SIZE, TiledImage, type Tile } from './tiledImage'

const LAYER_FILE_FORMAT = 'salp.texture.layers'
const LAYER_FILE_VERSION = 2

/** Pixels of one 32-row band: deflated RGBA in base64, or `null` when transparent. */
type EncodedBand = string | null

/**
 * A cel: its bands from top to bottom, a link to the same layer's cel in an
 * earlier frame, or empty. Version 1 files hold the whole cel in one string.
 */
type FileCel = EncodedBand[] | string | { link: number } | null

type FileLayer = {
  name: string
  kind: LayerKind
  visible: boolean
  locked: boolean
  opacity: number
  blend: BlendMode
  cels: FileCel[]
}

type LayerFile = {
  format: typeof LAYER_FILE_FORMAT
  version: number
  /** The texture this file belongs to, for people reading the file. */
  texture: string
  width: number
  height: number
  frames: number
  /** Bottom to top. */
  layers: FileLayer[]
  tags: Tag[]
}

/**
 * Where a texture's layer file lives: under `art/layers/` at the project root,
 * mirroring the texture's path. Packs never include it, and it can be
 * committed with the project. It is JSON, but named `.layers` so tools that
 * classify JSON files under `textures/` as texture sets leave it alone.
 */
export function layerFilePathFor(texturePath: string): string {
  const relative = texturePath.replace(/\\/g, '/').replace(/^\.?\//, '')
  return `art/layers/${relative}.layers`
}

/** Whether a sprite carries anything a plain PNG cannot hold. */
export function spriteNeedsLayerFile(sprite: Sprite): boolean {
  if (sprite.layers.length > 1 || sprite.tags.length) return true
  const [layer] = sprite.layers
  if (!layer) return false
  if (
    layer.kind !== 'pixel' ||
    !layer.visible ||
    layer.locked ||
    layer.opacity !== 255 ||
    layer.blend !== 'normal'
  )
    return true
  if (sprite.cels.size < 2) return false
  const images = new Set<TiledImage>()
  for (const { image } of sprite.cels.values()) {
    if (images.has(image)) return true
    images.add(image)
  }
  return false
}

/** An image's bands and the tiles they were encoded from. */
type CelEncoding = { readonly tiles: readonly (Tile | null)[]; readonly bands: EncodedBand[] }

/**
 * What earlier encodes of a document produced. Tiles are immutable once an
 * edit ends, so a band is current exactly while its tiles are the same ones,
 * and a stroke re-encodes only the bands it painted.
 */
export type LayerEncodings = WeakMap<TiledImage, CelEncoding>

/** Serialize layers, frames and tags; cels are bands of deflated RGBA, linked cels references. */
export async function encodeLayerFile(
  sprite: Sprite,
  texturePath: string,
  encodings: LayerEncodings = new WeakMap()
): Promise<string> {
  const pending: Promise<void>[] = []
  const layers = sprite.layers.map(layer => {
    const seen = new Map<TiledImage, number>()
    const cels = sprite.frames.map((frame, frameIndex): FileCel => {
      const image = sprite.cels.get(celKey(layer.id, frame.id))?.image
      // A blank image can still be the target of a link in a later frame.
      if (!image) return null
      const earlier = seen.get(image)
      if (earlier !== undefined) return { link: earlier }
      seen.set(image, frameIndex)
      return encodeCel(image, encodings, pending)
    })
    return { layer, cels }
  })
  await Promise.all(pending)
  const head = JSON.stringify(
    {
      format: LAYER_FILE_FORMAT,
      version: LAYER_FILE_VERSION,
      texture: texturePath,
      width: sprite.width,
      height: sprite.height,
      frames: sprite.frames.length,
      tags: sprite.tags
    },
    null,
    2
  )
  // Bands are base64, which needs no escaping, so the pixels are joined as they
  // are. One band per line keeps diffs of a committed file to what was painted.
  const parts = [head.slice(0, -2), ',\n  "layers": [']
  layers.forEach(({ layer, cels }, index) => {
    const { name, kind, visible, locked, opacity, blend } = layer
    const settings = JSON.stringify({ name, kind, visible, locked, opacity, blend })
    parts.push(index ? ',\n    ' : '\n    ', settings.slice(0, -1), ',"cels":[')
    cels.forEach((cel, frame) => {
      if (frame) parts.push(',')
      if (Array.isArray(cel)) {
        cel.forEach((band, row) => {
          parts.push(row ? ',\n' : '[\n', band === null ? 'null' : `"${band}"`)
        })
        parts.push(']')
      } else parts.push(JSON.stringify(cel))
    })
    parts.push(']}')
  })
  parts.push('\n  ]\n}\n')
  return parts.join('')
}

/** The bands of `image`; ones that are not current are filled in by `pending`. */
function encodeCel(
  image: TiledImage,
  encodings: LayerEncodings,
  pending: Promise<void>[]
): EncodedBand[] {
  const { tiles, columns, rows, width } = image
  const known = encodings.get(image)
  const bands = new Array<EncodedBand>(rows).fill(null)
  const work: Promise<void>[] = []
  for (let row = 0; row < rows; row++) {
    let current = known !== undefined
    let empty = true
    for (let index = row * columns; index < (row + 1) * columns; index++) {
      if (tiles[index]) empty = false
      if (current && known!.tiles[index] !== tiles[index]) current = false
    }
    if (empty) continue
    if (current) {
      bands[row] = known!.bands[row]!
      continue
    }
    const y = row * TILE_SIZE
    const height = Math.min(TILE_SIZE, image.height - y)
    // Read now: an edit may start while the bands are being compressed.
    const pixels = image.readPixels({ x: 0, y, width, height })
    work.push(
      compress(new Uint8Array(pixels.buffer)).then(encoded => {
        bands[row] = encoded
      })
    )
  }
  if (!work.length && known) return bands
  const encoded = Promise.all(work)
  // An open edit still writes into its tiles, so they do not identify pixels yet.
  if (image.editing) pending.push(encoded.then(() => {}))
  else {
    const snapshot = tiles.slice()
    pending.push(encoded.then(() => void encodings.set(image, { tiles: snapshot, bands })))
  }
  return bands
}

/**
 * Read a layer file back into a sprite, or `null` when it is not one, is from
 * a newer version, or no longer matches the texture: the texture file stays
 * the source of truth, so layers whose merged frames differ from `strip` (the
 * texture's pixels) are ignored rather than shown. `encodings` takes the file's
 * bands, so the first edit does not encode everything again.
 */
export async function decodeLayerFile(
  source: string,
  strip: { width: number; height: number; rgba: Uint8Array | Uint8ClampedArray },
  encodings?: LayerEncodings,
  onMismatch?: () => void
): Promise<Sprite | null> {
  const mismatch = () => {
    onMismatch?.()
    return null
  }
  let file: LayerFile
  try {
    file = JSON.parse(source) as LayerFile
  } catch {
    return null
  }
  if (
    file?.format !== LAYER_FILE_FORMAT ||
    !Number.isInteger(file.version) ||
    file.version > LAYER_FILE_VERSION
  )
    return null
  const { width, height } = file
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return null
  if (
    !Array.isArray(file.layers) ||
    !file.layers.length ||
    !Number.isInteger(file.frames) ||
    file.frames < 1
  )
    return null
  if (strip.width !== width || strip.height !== height * file.frames) return mismatch()
  const frames: Frame[] = Array.from({ length: file.frames }, (_, index) => ({
    id: `f${index + 1}`
  }))
  const layers: Layer[] = []
  const cels = new Map<string, Cel>()
  let nextId = file.frames + 1
  const decompressTasks: Array<{
    layerIndex: number
    frameIndex: number
    cel: string | EncodedBand[]
  }> = []
  for (let layerIndex = 0; layerIndex < file.layers.length; layerIndex++) {
    const entry = file.layers[layerIndex]!
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Array.isArray(entry.cels))
      return null
    if (entry.opacity !== undefined && !Number.isFinite(entry.opacity)) return null
    const id = `l${nextId++}`
    layers.push({
      id,
      name:
        typeof entry.name === 'string' && entry.name.trim()
          ? entry.name
          : `Layer ${layers.length + 1}`,
      kind: entry.kind === 'reference' ? 'reference' : 'pixel',
      visible: entry.visible !== false,
      locked: entry.locked === true,
      opacity: Math.max(0, Math.min(255, Math.round(entry.opacity ?? 255))),
      blend: BLEND_MODES.includes(entry.blend) ? entry.blend : 'normal'
    })
    const entryCels = entry.cels
    if (entryCels.length > file.frames) return null
    for (let frameIndex = 0; frameIndex < entryCels.length; frameIndex++) {
      const cel = entryCels[frameIndex]
      if (typeof cel === 'string' || Array.isArray(cel)) {
        decompressTasks.push({ layerIndex, frameIndex, cel })
      }
    }
  }
  const decompressed = await Promise.all(
    decompressTasks.map(task => decodeCel(task.cel, width, height))
  ).catch(() => null)
  if (!decompressed) return null
  const decodedByLayer: Array<Map<number, TiledImage>> = Array.from(
    { length: file.layers.length },
    () => new Map()
  )
  for (let index = 0; index < decompressTasks.length; index++) {
    const bytes = decompressed[index]!
    if (!bytes) return null
    const task = decompressTasks[index]!
    const image = TiledImage.fromRgba(width, height, bytes)
    // Decoding skips whitespace, but bands are written back unescaped.
    if (Array.isArray(task.cel) && !task.cel.some(band => band !== null && /\s/.test(band)))
      encodings?.set(image, { tiles: image.tiles.slice(), bands: task.cel })
    decodedByLayer[task.layerIndex]!.set(task.frameIndex, image)
  }
  for (let layerIndex = 0; layerIndex < file.layers.length; layerIndex++) {
    const entry = file.layers[layerIndex]!
    const id = layers[layerIndex]!.id
    const decoded = decodedByLayer[layerIndex]!
    const images: (TiledImage | null)[] = []
    for (const [index, cel] of entry.cels.entries()) {
      let image: TiledImage | null = null
      if (typeof cel === 'string' || Array.isArray(cel)) {
        image = decoded.get(index) ?? null
      } else if (cel && typeof cel === 'object' && Number.isInteger(cel.link)) {
        image = images[cel.link] ?? null
        if (!image) return null
      } else if (cel !== null) return null
      images.push(image)
      if (image) cels.set(celKey(id, frames[index]!.id), { image })
    }
  }
  const sprite: Sprite = {
    width,
    height,
    layers,
    frames,
    cels,
    tags: Array.isArray(file.tags)
      ? file.tags.filter(
          tag =>
            Number.isInteger(tag?.from) &&
            Number.isInteger(tag.to) &&
            tag.from >= 0 &&
            tag.from <= tag.to &&
            tag.to < file.frames
        )
      : [],
    palette: [],
    nextId
  }
  const merged = spriteToStrip(sprite).rgba
  if (merged.length !== strip.rgba.length) return null
  return matchesFlatTexture(merged, strip.rgba) ? sprite : mismatch()
}

/** Flat textures can have cleared the hidden color of a transparent texel. */
export function matchesFlatTexture(
  merged: Uint8Array | Uint8ClampedArray,
  flatTexture: Uint8Array | Uint8ClampedArray
): boolean {
  if (merged.length !== flatTexture.length) return false
  const mergedPixels = pixelView(merged)
  const stripPixels = pixelView(flatTexture)
  for (let index = 0; index < mergedPixels.length; index++) {
    const pixel = mergedPixels[index]!
    const flat = stripPixels[index]
    if (pixel !== flat && !(flat === 0 && pixel >>> 24 === 0)) return false
  }
  return true
}

/** A cel's RGBA bytes, or `null` when they do not fill `width`×`height`. */
async function decodeCel(
  cel: string | EncodedBand[],
  width: number,
  height: number
): Promise<Uint8Array | null> {
  if (typeof cel === 'string') {
    const bytes = await decompress(cel)
    return bytes.length === width * height * 4 ? bytes : null
  }
  if (cel.length !== Math.ceil(height / TILE_SIZE)) return null
  if (!cel.every(band => band === null || typeof band === 'string')) return null
  const bandBytes = width * TILE_SIZE * 4
  const bytes = new Uint8Array(width * height * 4)
  const decoded = await Promise.all(cel.map(band => (band === null ? null : decompress(band))))
  for (let row = 0; row < decoded.length; row++) {
    const band = decoded[row]
    if (!band) continue
    const at = row * bandBytes
    if (band.length !== Math.min(bandBytes, bytes.length - at)) return null
    bytes.set(band, at)
  }
  return bytes
}

async function compress(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))
  return toBase64(new Uint8Array(await new Response(stream).arrayBuffer()))
}

async function decompress(base64: string): Promise<Uint8Array> {
  const stream = new Blob([fromBase64(base64) as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

type Uint8ArrayBase64 = Uint8Array & { toBase64?: () => string }
type Uint8ArrayConstructorBase64 = typeof Uint8Array & {
  fromBase64?: (base64: string) => Uint8Array
}

function toBase64(bytes: Uint8Array): string {
  const native = (bytes as Uint8ArrayBase64).toBase64
  if (typeof native === 'function') return native.call(bytes)
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  return btoa(binary)
}

function fromBase64(base64: string): Uint8Array {
  const native = (Uint8Array as Uint8ArrayConstructorBase64).fromBase64
  if (typeof native === 'function') return native(base64)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

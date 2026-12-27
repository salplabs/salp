import { validateTextureOperation } from '@salpland/agent-host/textureContracts'
import { makeImageData } from '@salpland/asset-source/imageData'
import {
  extractRegion,
  floodFill,
  normalizeRect,
  pointInRect,
  rasterizeShape
} from '@salpland/editor-texture'
import { FACE_NAMES, parseGeometryDocument, type EditableGeometry } from '@salpland/editor-model'
import { geometryFaceTexels } from './geometryFaces'
import type {
  EditOutcome,
  FaceRegion,
  Palette,
  Rgba,
  TextureOperation,
  TextureToolkit,
  ToolkitGeometry
} from '~/workbench/agent/textureToolkit'

/**
 * Texture editing for the agent, on the same pixel helpers as the texture editor and the same box-UV
 * mapping as the model preview, so what the agent paints lands where the user sees it. Pure: images
 * come in decoded and go out as `ImageData`; reading, writing and rendering previews is the host's job.
 */

/**
 * Every textured face of a geometry, in pixels of a texture `scale` times the geometry's
 * `texture_width`/`texture_height` (2 for a 2× HD texture). Zero-area faces are omitted.
 */
export function geometryFaces(geometry: EditableGeometry, scale = 1): FaceRegion[] {
  return geometryFaceTexels(geometry).map(region => ({
    bone: region.bone,
    cube: region.cube,
    face: region.face,
    x: Math.round(region.x * scale),
    y: Math.round(region.y * scale),
    w: Math.round(region.width * scale),
    h: Math.round(region.height * scale),
    flipX: region.flipX,
    flipY: region.flipY
  }))
}

/** `head/north`, `head/1/north`, `head` (every face of a bone) or `{ bone, cube?, face? }`. */
export function resolveFaces(
  regions: readonly FaceRegion[],
  target: unknown
): FaceRegion[] | string {
  let bone: string | undefined
  let cube: number | undefined
  let face: string | undefined
  if (typeof target === 'string') {
    const parts = target
      .split('/')
      .map(part => part.trim())
      .filter(Boolean)
    bone = parts[0]
    if (parts.length === 3) {
      cube = Number(parts[1])
      face = parts[2]
    } else if (parts.length === 2) {
      if (/^\d+$/.test(parts[1]!)) cube = Number(parts[1])
      else face = parts[1]
    }
  } else if (target && typeof target === 'object') {
    const value = target as Record<string, unknown>
    bone = typeof value.bone === 'string' ? value.bone : undefined
    cube = typeof value.cube === 'number' ? value.cube : undefined
    face = typeof value.face === 'string' ? value.face : undefined
  }
  if (!bone)
    return 'A face target needs a bone, e.g. "head/north" or { "bone": "head", "face": "north" }.'
  if (face && !(FACE_NAMES as readonly string[]).includes(face))
    return `Unknown face "${face}". Use north, south, east, west, up or down.`
  const found = regions.filter(
    region =>
      region.bone === bone &&
      (cube === undefined || region.cube === cube) &&
      (!face || region.face === face)
  )
  if (!found.length) {
    const bones = [...new Set(regions.map(region => region.bone))]
    return bones.includes(bone)
      ? `Bone "${bone}" has no ${face ?? ''} face${cube !== undefined ? ` on cube ${cube}` : ''} with texture space.`
      : `No bone "${bone}". Bones: ${bones.join(', ')}.`
  }
  return found
}

function parseHex(value: string): Rgba | null {
  const hex = value.trim().replace(/^#/, '')
  if (!/^(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return null
  const channel = (index: number) => Number.parseInt(hex.slice(index, index + 2), 16)
  return [channel(0), channel(2), channel(4), hex.length === 8 ? channel(6) : 255]
}

export function rgbaHex(rgba: Rgba | readonly number[]): string {
  const hex = (value: number) => value.toString(16).padStart(2, '0')
  const base = `#${hex(rgba[0]!)}${hex(rgba[1]!)}${hex(rgba[2]!)}`
  return rgba[3] === 255 ? base : `${base}${hex(rgba[3]!)}`
}

export function parsePalette(value: unknown): Palette | string {
  const palette: Palette = new Map()
  if (value === undefined || value === null) return palette
  if (typeof value !== 'object' || Array.isArray(value))
    return 'palette must map names to #RRGGBB or #RRGGBBAA colors.'
  for (const [name, color] of Object.entries(value as Record<string, unknown>)) {
    const rgba = typeof color === 'string' ? parseHex(color) : null
    if (!rgba) return `Palette color "${name}" must be #RRGGBB or #RRGGBBAA.`
    palette.set(name, rgba)
  }
  return palette
}

/** A palette name, `#RRGGBB(AA)` or `transparent`. With a strict palette, only palette colors pass. */
function resolveColor(value: unknown, palette: Palette, strict: boolean): Rgba | string {
  if (typeof value !== 'string' || !value.trim()) return 'color must be a palette name or #RRGGBB.'
  const named = palette.get(value)
  if (named) return named
  const rgba = value === 'transparent' ? ([0, 0, 0, 0] as Rgba) : parseHex(value)
  if (!rgba) return `Unknown color "${value}". Use a palette name or #RRGGBB.`
  if (
    strict &&
    rgba[3] > 0 &&
    ![...palette.values()].some(entry => entry.every((channel, index) => channel === rgba[index]))
  ) {
    return `${value} is not in the palette. Use one of: ${[...palette.keys()].join(', ')}.`
  }
  return rgba
}

/** Most frequent colors first, for summaries and style references. */
export function colorHistogram(image: ImageData, limit = 16): { hex: string; count: number }[] {
  const counts = new Map<number, number>()
  const data = image.data
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 3] === 0) continue
    const key =
      ((data[index]! << 24) |
        (data[index + 1]! << 16) |
        (data[index + 2]! << 8) |
        data[index + 3]!) >>>
      0
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, count]) => ({
      hex: rgbaHex([(key >>> 24) & 255, (key >>> 16) & 255, (key >>> 8) & 255, key & 255]),
      count
    }))
}

export function uniqueColorCount(image: ImageData): number {
  const seen = new Set<number>()
  const data = image.data
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 3] === 0) continue
    seen.add(
      ((data[index]! << 24) |
        (data[index + 1]! << 16) |
        (data[index + 2]! << 8) |
        data[index + 3]!) >>>
        0
    )
  }
  return seen.size
}

export function transparentShare(image: ImageData): number {
  let clear = 0
  for (let index = 3; index < image.data.length; index += 4) if (image.data[index] === 0) clear++
  return clear / (image.width * image.height)
}

type Rect = { x: number; y: number; w: number; h: number }

type State = {
  image: ImageData
  palette: Palette
  strict: boolean
  faces: readonly FaceRegion[] | null
  /** Pixels operations may change; null means everywhere. */
  selection: Uint8Array | null
  changed: Set<number>
}

function int(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null
}

function point(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null
  const x = int(value[0])
  const y = int(value[1])
  return x === null || y === null ? null : [x, y]
}

function rectOf(value: unknown): Rect | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const x = int(raw.x)
  const y = int(raw.y)
  const w = int(raw.w ?? raw.width)
  const h = int(raw.h ?? raw.height)
  return x === null || y === null || w === null || h === null || w <= 0 || h <= 0
    ? null
    : { x, y, w, h }
}

function visibleRect(image: ImageData, area: Rect) {
  if (area.w <= 0 || area.h <= 0) return null
  return normalizeRect(
    area.x,
    area.y,
    area.x + area.w - 1,
    area.y + area.h - 1,
    image.width,
    image.height
  )
}

function eachPixel(image: ImageData, area: Rect, visit: (x: number, y: number) => void) {
  const rect = visibleRect(image, area)
  if (!rect) return
  for (let y = rect.y; y < rect.y + rect.height; y++)
    for (let x = rect.x; x < rect.x + rect.width; x++) visit(x, y)
}

function set(state: State, x: number, y: number, rgba: Rgba, clip: Rect | null) {
  const { image } = state
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return
  if (clip && (x < clip.x || y < clip.y || x >= clip.x + clip.w || y >= clip.y + clip.h)) return
  const index = y * image.width + x
  if (state.selection && !state.selection[index]) return
  const offset = index * 4
  const data = image.data
  if (
    data[offset] === rgba[0] &&
    data[offset + 1] === rgba[1] &&
    data[offset + 2] === rgba[2] &&
    data[offset + 3] === rgba[3]
  )
    return
  data[offset] = rgba[0]
  data[offset + 1] = rgba[1]
  data[offset + 2] = rgba[2]
  data[offset + 3] = rgba[3]
  state.changed.add(index)
}

/** Where an operation applies: whole image, a rectangle, or face regions (coordinates become face-local). */
function targets(state: State, operation: TextureOperation): Rect[] | string {
  if (operation.face !== undefined) {
    if (!state.faces)
      return "Face targets need a geometry. Pass geometry with the model's .geo.json path or identifier."
    const faces = resolveFaces(state.faces, operation.face)
    return typeof faces === 'string'
      ? faces
      : faces.map(face => ({ x: face.x, y: face.y, w: face.w, h: face.h }))
  }
  if (operation.region !== undefined) {
    const rect = rectOf(operation.region)
    return rect ? [rect] : 'region needs x, y, w and h (w and h above 0).'
  }
  return [{ x: 0, y: 0, w: state.image.width, h: state.image.height }]
}

function colorOf(
  state: State,
  operation: { color?: string; to?: unknown },
  key: 'color' | 'to' = 'color'
): Rgba | string {
  return resolveColor(operation[key], state.palette, state.strict)
}

function apply(state: State, operation: TextureOperation): string | null {
  const areas = targets(state, operation)
  if (typeof areas === 'string') return areas
  const local = operation.face !== undefined || operation.region !== undefined
  switch (operation.op) {
    case 'fill':
    case 'clear': {
      const rgba: Rgba | string =
        operation.op === 'clear' ? [0, 0, 0, 0] : colorOf(state, operation)
      if (typeof rgba === 'string') return rgba
      for (const area of areas) eachPixel(state.image, area, (x, y) => set(state, x, y, rgba, null))
      return null
    }
    case 'rect': {
      const rgba = colorOf(state, operation)
      if (typeof rgba === 'string') return rgba
      const x = int(operation.x)
      const y = int(operation.y)
      const w = int(operation.w)
      const h = int(operation.h)
      if (x === null || y === null || w === null || h === null || w <= 0 || h <= 0)
        return 'rect needs x, y, w and h.'
      for (const area of areas) {
        const ox = local ? area.x : 0
        const oy = local ? area.y : 0
        const points = rasterizeShape(
          'rectangle',
          { x: ox + x, y: oy + y },
          { x: ox + x + w - 1, y: oy + y + h - 1 },
          state.image.width,
          state.image.height,
          { filled: operation.filled !== false }
        )
        for (const { x: px, y: py } of points) set(state, px, py, rgba, local ? area : null)
      }
      return null
    }
    case 'line': {
      const rgba = colorOf(state, operation)
      if (typeof rgba === 'string') return rgba
      const from = point(operation.from)
      const to = point(operation.to)
      if (!from || !to) return 'line needs from and to as [x, y].'
      for (const area of areas) {
        const ox = local ? area.x : 0
        const oy = local ? area.y : 0
        for (const { x, y } of rasterizeShape(
          'line',
          { x: ox + from[0], y: oy + from[1] },
          { x: ox + to[0], y: oy + to[1] },
          state.image.width,
          state.image.height
        ))
          set(state, x, y, rgba, local ? area : null)
      }
      return null
    }
    case 'pixels': {
      const rgba = colorOf(state, operation)
      if (typeof rgba === 'string') return rgba
      if (!Array.isArray(operation.points)) return 'pixels needs points as [[x, y], …].'
      const points = operation.points.map(point)
      if (points.some(entry => !entry)) return 'Every point must be [x, y].'
      for (const area of areas) {
        for (const entry of points)
          set(
            state,
            (local ? area.x : 0) + entry![0],
            (local ? area.y : 0) + entry![1],
            rgba,
            local ? area : null
          )
      }
      return null
    }
    case 'stamp': {
      // Small sprites as rows of characters; characters missing from `key` leave pixels unchanged.
      if (!Array.isArray(operation.rows) || !operation.rows.every(row => typeof row === 'string'))
        return 'stamp needs rows as strings.'
      const key =
        operation.key && typeof operation.key === 'object'
          ? (operation.key as Record<string, unknown>)
          : {}
      const colors = new Map<string, Rgba>()
      for (const [char, color] of Object.entries(key)) {
        if ([...char].length !== 1) return `stamp key "${char}" must be one character.`
        const rgba = resolveColor(color, state.palette, state.strict)
        if (typeof rgba === 'string') return `stamp key "${char}": ${rgba}`
        colors.set(char, rgba)
      }
      const x0 = int(operation.x) ?? 0
      const y0 = int(operation.y) ?? 0
      for (const area of areas) {
        const ox = (local ? area.x : 0) + x0
        const oy = (local ? area.y : 0) + y0
        ;(operation.rows as string[]).forEach((row, dy) => {
          ;[...row].forEach((char, dx) => {
            const rgba = colors.get(char)
            if (rgba) set(state, ox + dx, oy + dy, rgba, local ? area : null)
          })
        })
      }
      return null
    }
    case 'flood_fill': {
      const rgba = colorOf(state, operation)
      if (typeof rgba === 'string') return rgba
      const x = int(operation.x)
      const y = int(operation.y)
      if (x === null || y === null) return 'flood_fill needs x and y.'
      const tolerance = Math.max(0, Math.min(255, int(operation.tolerance) ?? 0))
      for (const area of areas) {
        const sx = (local ? area.x : 0) + x
        const sy = (local ? area.y : 0) + y
        const before = new Uint8ClampedArray(state.image.data)
        floodFill(state.image, sx, sy, rgba, {
          tolerance,
          canPaint: (px, py) =>
            (!local ||
              (px >= area.x && py >= area.y && px < area.x + area.w && py < area.y + area.h)) &&
            (!state.selection || !!state.selection[py * state.image.width + px])
        })
        for (let index = 0; index < before.length; index += 4) {
          if (
            before[index] !== state.image.data[index] ||
            before[index + 1] !== state.image.data[index + 1] ||
            before[index + 2] !== state.image.data[index + 2] ||
            before[index + 3] !== state.image.data[index + 3]
          )
            state.changed.add(index / 4)
        }
      }
      return null
    }
    case 'replace_color': {
      const from = resolveColor(operation.from, state.palette, false)
      if (typeof from === 'string') return `from: ${from}`
      const to = colorOf(state, operation, 'to')
      if (typeof to === 'string') return `to: ${to}`
      const tolerance = Math.max(0, Math.min(255, int(operation.tolerance) ?? 0))
      const data = state.image.data
      for (const area of areas) {
        eachPixel(state.image, area, (x, y) => {
          const offset = (y * state.image.width + x) * 4
          if (
            Math.max(
              Math.abs(data[offset]! - from[0]),
              Math.abs(data[offset + 1]! - from[1]),
              Math.abs(data[offset + 2]! - from[2]),
              Math.abs(data[offset + 3]! - from[3])
            ) <= tolerance
          )
            set(state, x, y, to, null)
        })
      }
      return null
    }
    case 'mirror': {
      const axis =
        operation.axis === 'vertical'
          ? 'vertical'
          : operation.axis === 'horizontal'
            ? 'horizontal'
            : null
      if (!axis) return 'mirror needs axis "horizontal" (left↔right) or "vertical" (top↔bottom).'
      const symmetry = operation.mode === 'symmetry'
      for (const area of areas) {
        const sample = readRect(state.image, area)
        eachPixel(state.image, area, (x, y) => {
          const sx = axis === 'horizontal' ? area.x + area.w - 1 - (x - area.x) : x
          const sy = axis === 'vertical' ? area.y + area.h - 1 - (y - area.y) : y
          if (symmetry && sx >= x && sy >= y) return
          set(state, x, y, sample(sx, sy), null)
        })
      }
      return null
    }
    case 'copy': {
      const source = copySource(state, operation.from)
      if (typeof source === 'string') return `from: ${source}`
      const flip =
        operation.flip === 'horizontal' || operation.flip === 'vertical' ? operation.flip : null
      const destinations: Rect[] = []
      if (
        operation.to !== undefined &&
        (typeof operation.to === 'string' ||
          (operation.to && typeof operation.to === 'object' && !Array.isArray(operation.to)))
      ) {
        if (!state.faces) return 'Copying to a face needs a geometry.'
        const faces = resolveFaces(state.faces, operation.to)
        if (typeof faces === 'string') return `to: ${faces}`
        destinations.push(...faces.map(face => ({ x: face.x, y: face.y, w: face.w, h: face.h })))
      } else {
        const to = point(operation.to)
        if (!to) return 'copy needs to as [x, y] or a face.'
        destinations.push({ x: to[0], y: to[1], w: source.w, h: source.h })
      }
      if (source.w <= 0 || source.h <= 0) return null
      const sample = readRect(state.image, source)
      for (const destination of destinations) {
        eachPixel(state.image, destination, (x, y) => {
          // Scale in the original rectangles, even when only part of either is visible.
          let sx = Math.floor(((x - destination.x) * source.w) / destination.w)
          let sy = Math.floor(((y - destination.y) * source.h) / destination.h)
          if (flip === 'horizontal') sx = source.w - 1 - sx
          if (flip === 'vertical') sy = source.h - 1 - sy
          set(state, x, y, sample(source.x + sx, source.y + sy), null)
        })
      }
      return null
    }
    case 'select': {
      if (operation.all === true) {
        state.selection = null
        return null
      }
      const mask =
        operation.add === true && state.selection
          ? state.selection
          : new Uint8Array(state.image.width * state.image.height)
      if (operation.color !== undefined) {
        const rgba = resolveColor(operation.color, state.palette, false)
        if (typeof rgba === 'string') return rgba
        const data = state.image.data
        for (const area of areas) {
          for (
            let y = Math.max(0, area.y);
            y < Math.min(state.image.height, area.y + area.h);
            y++
          ) {
            for (
              let x = Math.max(0, area.x);
              x < Math.min(state.image.width, area.x + area.w);
              x++
            ) {
              const offset = (y * state.image.width + x) * 4
              if (
                data[offset] === rgba[0] &&
                data[offset + 1] === rgba[1] &&
                data[offset + 2] === rgba[2] &&
                data[offset + 3] === rgba[3]
              )
                mask[y * state.image.width + x] = 1
            }
          }
        }
      } else {
        if (operation.face === undefined && operation.region === undefined)
          return 'select needs region, face, color, or all: true.'
        for (const area of areas) {
          for (
            let y = Math.max(0, area.y);
            y < Math.min(state.image.height, area.y + area.h);
            y++
          ) {
            for (let x = Math.max(0, area.x); x < Math.min(state.image.width, area.x + area.w); x++)
              mask[y * state.image.width + x] = 1
          }
        }
      }
      state.selection = mask
      return null
    }
  }
}

function copySource(state: State, value: unknown): Rect | string {
  if (typeof value === 'string' || (value && typeof value === 'object' && 'bone' in value)) {
    if (!state.faces) return 'Copying from a face needs a geometry.'
    const faces = resolveFaces(state.faces, value)
    if (typeof faces === 'string') return faces
    if (faces.length !== 1) return 'Copy from exactly one face, e.g. "head/north".'
    return { x: faces[0]!.x, y: faces[0]!.y, w: faces[0]!.w, h: faces[0]!.h }
  }
  return rectOf(value) ?? 'from needs { x, y, w, h } or a face.'
}

function readRect(image: ImageData, area: Rect) {
  const rect = visibleRect(image, area)
  const pixels = rect && extractRegion(image, rect).pixels
  return (x: number, y: number): Rgba => {
    if (!rect || !pixels || !pointInRect(x, y, rect)) return [0, 0, 0, 0]
    const offset = ((y - rect.y) * rect.width + x - rect.x) * 4
    return [pixels[offset]!, pixels[offset + 1]!, pixels[offset + 2]!, pixels[offset + 3]!]
  }
}

/** Apply operations in order; the first invalid one stops the batch and nothing is written. */
export function applyOperations(input: {
  image: ImageData
  operations: readonly TextureOperation[]
  palette: Palette
  strict: boolean
  faces: readonly FaceRegion[] | null
}): EditOutcome | string {
  const image = makeImageData(
    input.image.width,
    input.image.height,
    new Uint8ClampedArray(input.image.data)
  )
  const state: State = {
    image,
    palette: input.palette,
    strict: input.strict,
    faces: input.faces,
    selection: null,
    changed: new Set()
  }
  for (const [index, operation] of input.operations.entries()) {
    const invalid = validateTextureOperation(operation)
    if (invalid) return `Operation ${index + 1}: ${invalid}`
    const error = apply(state, operation)
    if (error) return `Operation ${index + 1} (${operation.op}): ${error}`
  }
  return { image, changed: state.changed.size }
}

/** A texture laid out for a geometry: every face filled, colored by bone, up lighter and down darker. */
export function blockOutTexture(
  width: number,
  height: number,
  faces: readonly FaceRegion[],
  colors: ReadonlyMap<string, Rgba>
): ImageData {
  const image = makeImageData(width, height)
  const shade = (rgba: Rgba, face: FaceRegion['face']): Rgba => {
    const factor =
      face === 'up'
        ? 1.18
        : face === 'down'
          ? 0.72
          : face === 'north'
            ? 1
            : face === 'south'
              ? 0.9
              : 0.82
    return [
      Math.min(255, Math.round(rgba[0] * factor)),
      Math.min(255, Math.round(rgba[1] * factor)),
      Math.min(255, Math.round(rgba[2] * factor)),
      rgba[3]
    ]
  }
  for (const region of faces) {
    const rgba = shade(colors.get(region.bone) ?? [160, 160, 160, 255], region.face)
    for (let y = region.y; y < region.y + region.h; y++) {
      for (let x = region.x; x < region.x + region.w; x++) {
        if (x < 0 || y < 0 || x >= width || y >= height) continue
        const offset = (y * width + x) * 4
        image.data[offset] = rgba[0]
        image.data[offset + 1] = rgba[1]
        image.data[offset + 2] = rgba[2]
        image.data[offset + 3] = rgba[3]
      }
    }
  }
  return image
}

/** Distinct, muted colors for bones that have none given. */
export function boneColors(bones: readonly string[], given: Palette): Map<string, Rgba> {
  const colors = new Map<string, Rgba>()
  bones.forEach((bone, index) => {
    const named = given.get(bone)
    if (named) {
      colors.set(bone, named)
      return
    }
    const hue = (index * 137.508) % 360
    const [r, g, b] = hslToRgb(hue, 0.35, 0.55)
    colors.set(bone, [r, g, b, 255])
  })
  return colors
}

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation
  const segment = hue / 60
  const second = chroma * (1 - Math.abs((segment % 2) - 1))
  const [r, g, b] =
    segment < 1
      ? [chroma, second, 0]
      : segment < 2
        ? [second, chroma, 0]
        : segment < 3
          ? [0, chroma, second]
          : segment < 4
            ? [0, second, chroma]
            : segment < 5
              ? [second, 0, chroma]
              : [chroma, 0, second]
  const match = lightness - chroma / 2
  return [
    Math.round((r + match) * 255),
    Math.round((g + match) * 255),
    Math.round((b + match) * 255)
  ]
}

function geometryOf(geometry: EditableGeometry): ToolkitGeometry {
  const description = geometry.description as Record<string, unknown>
  const size = (value: unknown) => (typeof value === 'number' && value > 0 ? value : null)
  return {
    identifier: String(description.identifier ?? 'geometry'),
    textureWidth: size(description.texture_width),
    textureHeight: size(description.texture_height),
    bones: geometry.bones.map(bone => ({ name: bone.name, cubes: bone.cubes.length })),
    faces: scale => geometryFaces(geometry, scale)
  }
}

/** Lent to the IDE agent through the texture feature's contribution. */
export const textureAgentToolkit: TextureToolkit = {
  id: 'texture',
  parseGeometries: json => (parseGeometryDocument(json)?.geometries ?? []).map(geometryOf),
  resolveFaces,
  parsePalette,
  applyOperations,
  blockOutTexture,
  boneColors,
  colorHistogram,
  uniqueColorCount,
  transparentShare,
  rgbaHex,
  makeImage: (width, height) => makeImageData(width, height)
}

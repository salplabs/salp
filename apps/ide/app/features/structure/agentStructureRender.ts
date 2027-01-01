import type {
  StructureBox,
  StructureFrame,
  StructureGrid,
  StructureView
} from '~/workbench/agent/tools/structureToolkit'

type Rgba = [number, number, number, number]

/** Longest side of one rendered view; the contact sheet scales cells down further if needed. */
const SIDE = 480

/**
 * Material colors by identifier keyword. More specific keywords come first. These are
 * approximations for reading shape and material, not texture-accurate previews.
 */
const MATERIALS: readonly [RegExp, string][] = [
  [/structure_block|jigsaw/, '#7a4fa3'],
  [/glass/, '#cfe8f0'],
  [/water/, '#3b6fd8'],
  [/lava|magma/, '#e8621c'],
  [/ice/, '#9cc0f4'],
  [/leaves|azalea|vine|moss|grass_block|grass|fern|lily|kelp|seagrass/, '#4f8f35'],
  [/cactus|bamboo|sugar_cane/, '#5b9a3c'],
  [/(?:warped|crimson)_(?:planks|stem|hyphae|slab|stairs|fence|door|trapdoor)/, '#6e3e5c'],
  [/dark_oak/, '#4b3220'],
  [/spruce/, '#6b4d2e'],
  [/birch/, '#c8b77a'],
  [/jungle/, '#a2734c'],
  [/acacia/, '#a95a32'],
  [/mangrove/, '#773632'],
  [/cherry/, '#e2b2a8'],
  [/pale_oak/, '#e3d9d0'],
  [/log|wood|stem|hyphae/, '#6b5133'],
  [/planks|oak|fence|door|trapdoor|bookshelf|barrel|chest|crafting|ladder|sign/, '#a4834f'],
  [/deepslate/, '#4d4d52'],
  [/blackstone|basalt|obsidian|coal/, '#2e2a33'],
  [/netherrack|nether_brick|crimson/, '#6e2a2a'],
  [/end_stone|purpur/, '#d9d49a'],
  [/sandstone|sand(?!stone)/, '#dccf9a'],
  [/red_sand|terracotta/, '#a35a3b'],
  [/gravel|tuff|andesite|cobble|stone|brick|polished|granite|diorite|calcite|smooth/, '#8b8b8b'],
  [/dirt|mud|podzol|farmland|path|soul/, '#7a5636'],
  [/clay/, '#a0a7b3'],
  [/snow|quartz|bone_block|white/, '#f0f0ee'],
  [/gold/, '#f2cc3a'],
  [/iron|anvil|chain|cauldron|hopper/, '#c9c9c9'],
  [/copper/, '#c4734e'],
  [/diamond/, '#5fd9d0'],
  [/emerald/, '#3bc464'],
  [/redstone|red_/, '#b32b26'],
  [/lapis|blue_/, '#2f50a8'],
  [/orange_/, '#e07a1f'],
  [/magenta_/, '#b84ab0'],
  [/light_blue_/, '#4aa8d8'],
  [/yellow_/, '#e8c832'],
  [/lime_/, '#76c02c'],
  [/pink_/, '#e88aa8'],
  [/light_gray_/, '#9d9d97'],
  [/gray_/, '#4a4f53'],
  [/cyan_/, '#16888f'],
  [/purple_/, '#792aa8'],
  [/brown_/, '#734a2a'],
  [/green_/, '#556e1c'],
  [/black_/, '#1e1e22'],
  [/wool|carpet|concrete|bed/, '#e8e8e8'],
  [/torch|lantern|glowstone|shroomlight|sea_lantern|froglight/, '#f6d878']
]
const TRANSLUCENT = /glass|water|ice(?!_)|leaves|slime|honey_block|barrier/

const colors = new Map<string, Rgba>()
export function blockColor(name: string): Rgba {
  const cached = colors.get(name)
  if (cached) return cached
  const id = name.replace(/^minecraft:/, '')
  let hex = MATERIALS.find(([pattern]) => pattern.test(id))?.[1]
  if (!hex) {
    // Unlisted and custom blocks get a stable muted color from their name.
    let hash = 0
    for (const character of name) hash = (hash * 31 + character.charCodeAt(0)) >>> 0
    const hue = hash % 360
    hex = hsl(hue, 0.35, 0.55)
  }
  const value: Rgba = [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
    TRANSLUCENT.test(id) ? 150 : 255
  ]
  colors.set(name, value)
  return value
}

function hsl(hue: number, saturation: number, lightness: number) {
  const a = saturation * Math.min(lightness, 1 - lightness)
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12
    return Math.round(255 * (lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
      .toString(16)
      .padStart(2, '0')
  }
  return `#${channel(0)}${channel(8)}${channel(4)}`
}

/** Which cells are drawn: in the box, at or below the cut, and not air or structure void. */
function visibility(grid: StructureGrid, box?: StructureBox, cutY?: number) {
  const [sx, sy, sz] = grid.size
  const min = box?.min ?? [0, 0, 0],
    max = box?.max ?? [sx - 1, sy - 1, sz - 1]
  const top = Math.min(max[1], cutY ?? max[1])
  const drawn = grid.palette.map(
    block => block.name !== 'minecraft:air' && block.name !== 'minecraft:structure_void'
  )
  const color = grid.palette.map(block => blockColor(block.name))
  return {
    min,
    max: [max[0], top, max[2]] as const,
    color(x: number, y: number, z: number): Rgba | null {
      if (x < min[0] || y < min[1] || z < min[2] || x > max[0] || y > top || z > max[2]) return null
      const index = grid.cells[(x * sy + y) * sz + z]!
      return index >= 0 && drawn[index] ? color[index]! : null
    }
  }
}

type Face = { points: [number, number][]; color: Rgba }

/**
 * Isometric faces in painter's order, seen from the south-east (`isometric`) or north-west
 * (`isometric_back`) and above. Only faces next to empty, cut or translucent cells are emitted.
 */
export function isometricFaces(
  grid: StructureGrid,
  back: boolean,
  box?: StructureBox,
  cutY?: number
): Face[] {
  const view = visibility(grid, box, cutY)
  const [x0, y0, z0] = view.min,
    [x1, y1, z1] = view.max
  // Mirror X and Z for the back view, so the same south-east projection applies.
  const at = (x: number, y: number, z: number) =>
    back ? view.color(x1 + x0 - x, y, z1 + z0 - z) : view.color(x, y, z)
  const project = (x: number, y: number, z: number): [number, number] => [x - z, (x + z) / 2 - y]
  const shade = (color: Rgba, factor: number): Rgba => [
    color[0] * factor,
    color[1] * factor,
    color[2] * factor,
    color[3]
  ]
  const open = (x: number, y: number, z: number) => {
    const neighbour = at(x, y, z)
    return !neighbour || neighbour[3] < 255
  }
  const faces: Face[] = []
  // Ascending x + y + z draws far cells first for a camera on the +X, +Y, +Z side.
  for (let sum = x0 + y0 + z0; sum <= x1 + y1 + z1; sum++) {
    for (let x = Math.max(x0, sum - y1 - z1); x <= Math.min(x1, sum - y0 - z0); x++) {
      for (let y = Math.max(y0, sum - x - z1); y <= Math.min(y1, sum - x - z0); y++) {
        const z = sum - x - y
        if (z < z0 || z > z1) continue
        const color = at(x, y, z)
        if (!color) continue
        if (open(x, y + 1, z))
          faces.push({
            color,
            points: [
              project(x, y + 1, z),
              project(x + 1, y + 1, z),
              project(x + 1, y + 1, z + 1),
              project(x, y + 1, z + 1)
            ]
          })
        if (open(x + 1, y, z))
          faces.push({
            color: shade(color, 0.8),
            points: [
              project(x + 1, y, z),
              project(x + 1, y + 1, z),
              project(x + 1, y + 1, z + 1),
              project(x + 1, y, z + 1)
            ]
          })
        if (open(x, y, z + 1))
          faces.push({
            color: shade(color, 0.64),
            points: [
              project(x, y, z + 1),
              project(x + 1, y, z + 1),
              project(x + 1, y + 1, z + 1),
              project(x, y + 1, z + 1)
            ]
          })
      }
    }
  }
  return faces
}

/** One pixel per visible block column, nearest block first, darker with depth. Columns follow InspectStructure for `top`. */
export function orthographicPixels(
  grid: StructureGrid,
  view: Exclude<StructureView, 'isometric' | 'isometric_back'>,
  box?: StructureBox,
  cutY?: number
) {
  const visible = visibility(grid, box, cutY)
  const [x0, y0, z0] = visible.min,
    [x1, y1, z1] = visible.max
  const span = (a: number, b: number) => Math.max(0, b - a + 1)
  // Image axes (column u, row v) and the ray that runs through the structure for each pixel.
  const axes = {
    top: {
      width: span(x0, x1),
      height: span(z0, z1),
      depth: span(y0, y1),
      cell: (u: number, v: number, d: number) => [x0 + u, y1 - d, z0 + v]
    },
    north: {
      width: span(x0, x1),
      height: span(y0, y1),
      depth: span(z0, z1),
      cell: (u: number, v: number, d: number) => [x1 - u, y1 - v, z0 + d]
    },
    south: {
      width: span(x0, x1),
      height: span(y0, y1),
      depth: span(z0, z1),
      cell: (u: number, v: number, d: number) => [x0 + u, y1 - v, z1 - d]
    },
    east: {
      width: span(z0, z1),
      height: span(y0, y1),
      depth: span(x0, x1),
      cell: (u: number, v: number, d: number) => [x1 - d, y1 - v, z1 - u]
    },
    west: {
      width: span(z0, z1),
      height: span(y0, y1),
      depth: span(x0, x1),
      cell: (u: number, v: number, d: number) => [x0 + d, y1 - v, z0 + u]
    }
  }[view]
  const pixels = new Uint8ClampedArray(axes.width * axes.height * 4)
  for (let v = 0; v < axes.height; v++) {
    for (let u = 0; u < axes.width; u++) {
      let red = 0,
        green = 0,
        blue = 0,
        alpha = 0
      for (let d = 0; d < axes.depth; d++) {
        const [x, y, z] = axes.cell(u, v, d) as [number, number, number]
        const color = visible.color(x, y, z)
        if (!color) continue
        const factor = 1 - 0.5 * Math.min(1, d / Math.max(8, axes.depth))
        const contribution = (color[3] / 255) * (1 - alpha)
        red += color[0] * factor * contribution
        green += color[1] * factor * contribution
        blue += color[2] * factor * contribution
        alpha += contribution
        if (alpha === 1) break
      }
      if (alpha)
        pixels.set(
          [red / alpha, green / alpha, blue / alpha, alpha * 255],
          (v * axes.width + u) * 4
        )
    }
  }
  return { width: axes.width, height: axes.height, pixels }
}

const LABELS: Record<StructureView, string> = {
  isometric: 'isometric from south-east',
  isometric_back: 'isometric from north-west',
  top: 'top (north up)',
  north: 'from north',
  south: 'from south',
  east: 'from east',
  west: 'from west'
}

function canvas(width: number, height: number) {
  const target =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height })
  const context = target.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null
  if (!context) throw new Error('Canvas2D is unavailable.')
  return context
}

const css = (color: Rgba) =>
  `rgba(${Math.round(color[0])}, ${Math.round(color[1])}, ${Math.round(color[2])}, ${color[3] / 255})`

function renderIsometric(
  grid: StructureGrid,
  back: boolean,
  box?: StructureBox,
  cutY?: number
): ImageData {
  const faces = isometricFaces(grid, back, box, cutY)
  if (!faces.length) return canvas(1, 1).createImageData(1, 1)
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity
  for (const face of faces)
    for (const [x, y] of face.points) {
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
  const unit = Math.min(48, (SIDE - 8) / Math.max(maxX - minX, maxY - minY, 1))
  const width = Math.ceil((maxX - minX) * unit) + 8,
    height = Math.ceil((maxY - minY) * unit) + 8
  const context = canvas(width, height)
  // Edges make individual blocks countable once they are large enough to see.
  const outline = unit >= 6
  context.lineWidth = 1
  context.lineJoin = 'round'
  for (const face of faces) {
    context.beginPath()
    face.points.forEach(([x, y], index) => {
      const px = (x - minX) * unit + 4,
        py = (y - minY) * unit + 4
      if (index) context.lineTo(px, py)
      else context.moveTo(px, py)
    })
    context.closePath()
    context.fillStyle = css(face.color)
    context.fill()
    context.strokeStyle = outline ? 'rgba(0, 0, 0, 0.35)' : css(face.color)
    context.stroke()
  }
  return context.getImageData(0, 0, width, height)
}

function renderOrthographic(
  grid: StructureGrid,
  view: Exclude<StructureView, 'isometric' | 'isometric_back'>,
  box?: StructureBox,
  cutY?: number
): ImageData {
  const { width, height, pixels } = orthographicPixels(grid, view, box, cutY)
  if (!width || !height) return canvas(1, 1).createImageData(1, 1)
  const scale = Math.max(1, Math.min(32, Math.floor(SIDE / Math.max(width, height))))
  const context = canvas(width * scale, height * scale)
  const image = context.createImageData(width * scale, height * scale)
  for (let y = 0; y < height * scale; y++) {
    for (let x = 0; x < width * scale; x++) {
      const source = (Math.floor(y / scale) * width + Math.floor(x / scale)) * 4
      const target = (y * width * scale + x) * 4
      // Darken one pixel along each block edge so cells can be counted.
      const edge = scale >= 6 && (x % scale === 0 || y % scale === 0) ? 0.75 : 1
      image.data[target] = pixels[source]! * edge
      image.data[target + 1] = pixels[source + 1]! * edge
      image.data[target + 2] = pixels[source + 2]! * edge
      image.data[target + 3] = pixels[source + 3]!
    }
  }
  return image
}

export async function renderStructureViews(
  grid: StructureGrid,
  input: { views: readonly StructureView[]; box?: StructureBox; cutY?: number }
): Promise<StructureFrame[]> {
  return input.views.map(view => ({
    label: LABELS[view],
    image:
      view === 'isometric' || view === 'isometric_back'
        ? renderIsometric(grid, view === 'isometric_back', input.box, input.cutY)
        : renderOrthographic(grid, view, input.box, input.cutY)
  }))
}

import { canvasDataUrl } from '~/shared/image/canvasDataUrl'
import { TINT_COLORS, type BlockTextureStore, type LoadedBlockTexture } from './blockTextures'
import { blockKey, type Face, type StudioBlock } from './studioTypes'
import { createBlockModelIconRenderer } from './blockModelIcons'
import { createSlots } from '~/shared/concurrencySlots'

/** Items drawn as flat sprites instead of cubes (plants, torches, rails…). */
const FLAT_ICON =
  /(?:sapling|flower|tulip|orchid|allium|bluet|daisy|cornflower|lily_of_the_valley|wither_rose|poppy|dandelion|short_grass|tall_grass|tallgrass|^grass$|fern|deadbush|dead_bush|mushroom$|fungus|roots|sprouts|sweet_berry|reeds|sugar_cane|wheat|carrots|potatoes|beetroot|nether_wart|web$|cobweb|seagrass|kelp|vines|torch|rail|lever|sign|banner|bush$|propagule|hanging_moss|petals|eyeblossom|torchflower|pitcher|amethyst_bud|amethyst_cluster|spore_blossom|redstone_wire|waterlily|lily_pad|ladder|iron_bars|glass_pane|candle$|bell$|chain$|lantern)/

export function isFlatIcon(name: string): boolean {
  const local = name.split(':').pop() ?? name
  return local !== 'sea_lantern' && local !== 'jack_o_lantern' && FLAT_ICON.test(local)
}

function tinted(texture: LoadedBlockTexture): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = texture.image.width
  canvas.height = texture.image.height
  const context = canvas.getContext('2d')!
  context.imageSmoothingEnabled = false
  context.drawImage(texture.image, 0, 0)
  if (texture.tint !== 'none') {
    const [r, g, b] = TINT_COLORS[texture.tint]
    context.globalCompositeOperation = 'multiply'
    context.fillStyle = `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`
    context.fillRect(0, 0, canvas.width, canvas.height)
    // Multiply fills transparent pixels; restore the original alpha.
    context.globalCompositeOperation = 'destination-in'
    context.drawImage(texture.image, 0, 0)
  }
  return canvas
}

function shade(context: CanvasRenderingContext2D, amount: number, path: () => void) {
  if (amount >= 1) return
  context.save()
  path()
  context.clip()
  context.globalCompositeOperation = 'source-atop'
  context.fillStyle = `rgba(0, 0, 0, ${1 - amount})`
  context.fillRect(-1000, -1000, 3000, 3000)
  context.restore()
}

/**
 * Render a 3/4 view block icon from its face textures. The cube is drawn
 * with three affine-mapped faces and Minecraft-like face shading.
 */
export async function renderBlockIcon(
  store: BlockTextureStore,
  block: StudioBlock,
  size = 64,
  models?: ReturnType<typeof createBlockModelIconRenderer>
): Promise<string | null> {
  const definition = await store.model(block, true)
  if (definition) {
    const renderer = models ?? createBlockModelIconRenderer(store)
    try {
      return await renderer.render(block, definition, size)
    } finally {
      if (!models) renderer.clear()
    }
  }
  const flat = isFlatIcon(block.name)
  const faces: Face[] = flat ? ['north'] : ['up', 'south', 'east']
  const textures = await Promise.all(faces.map(face => store.load(block, face)))
  if (!textures[0]) return null
  const scale = typeof window === 'undefined' ? 1 : Math.min(2, window.devicePixelRatio || 1)
  const pixels = Math.round(size * scale)
  const canvas = document.createElement('canvas')
  canvas.width = pixels
  canvas.height = pixels
  const context = canvas.getContext('2d')
  if (!context) return null
  context.imageSmoothingEnabled = false
  if (flat) {
    const image = tinted(textures[0])
    const inset = pixels * 0.1
    context.drawImage(image, inset, inset, pixels - inset * 2, pixels - inset * 2)
    return canvasDataUrl(canvas)
  }
  const [top, left, right] = textures.map(texture => (texture ? tinted(texture) : null))
  const w = (pixels / 2) * 0.92
  const h = w / 2
  const cx = pixels / 2
  const cy = pixels / 2 - h * 0.02
  // Top face: rhombus centered above the middle.
  const topY = cy - h
  if (top) {
    context.save()
    context.setTransform(
      w / top.width,
      h / top.height,
      -w / top.width,
      h / top.height,
      cx,
      topY - h
    )
    context.drawImage(top, 0, 0)
    context.restore()
  }
  const sideHeight = w * 1.08
  const leftImage = left ?? top
  if (leftImage) {
    context.save()
    context.setTransform(
      w / leftImage.width,
      h / leftImage.height,
      0,
      sideHeight / leftImage.height,
      cx - w,
      topY
    )
    context.drawImage(leftImage, 0, 0)
    context.restore()
    shade(context, 0.8, () => {
      context.beginPath()
      context.moveTo(cx - w, topY)
      context.lineTo(cx, topY + h)
      context.lineTo(cx, topY + h + sideHeight)
      context.lineTo(cx - w, topY + sideHeight)
      context.closePath()
    })
  }
  const rightImage = right ?? top
  if (rightImage) {
    context.save()
    context.setTransform(
      w / rightImage.width,
      -h / rightImage.height,
      0,
      sideHeight / rightImage.height,
      cx,
      topY + h
    )
    context.drawImage(rightImage, 0, 0)
    context.restore()
    shade(context, 0.62, () => {
      context.beginPath()
      context.moveTo(cx, topY + h)
      context.lineTo(cx + w, topY)
      context.lineTo(cx + w, topY + sideHeight)
      context.lineTo(cx, topY + h + sideHeight)
      context.closePath()
    })
  }
  return canvasDataUrl(canvas)
}

/** How many rendered icons a cache keeps before dropping the least recently used. */
const BLOCK_ICON_CACHE_SIZE = 512
/** How many icons render at once; the newest requests (the cards on screen) go first. */
const BLOCK_ICON_CONCURRENCY = 4

/** Rendered icons per texture store: bounded, rendered a few at a time. */
export function createBlockIconCache(
  store: BlockTextureStore,
  options: { size?: number; concurrency?: number } = {}
) {
  const limit = options.size ?? BLOCK_ICON_CACHE_SIZE
  const icons = new Map<string, Promise<string | null>>()
  const colors = new Map<string, number>()
  const models = createBlockModelIconRenderer(store)
  const slots = createSlots(options.concurrency ?? BLOCK_ICON_CONCURRENCY)
  // Clearing drops queued renders.
  let renders = new AbortController()
  return {
    icon(block: StudioBlock, size = 64): Promise<string | null> {
      const key = `${blockKey(block)}@${size}`
      let icon = icons.get(key)
      if (icon) {
        // Most recently used last, so eviction drops the oldest.
        icons.delete(key)
      } else {
        const rendering: Promise<string | null> = slots
          .run(() => renderBlockIcon(store, block, size, models), renders.signal)
          .catch(() => {
            // A failed texture request retries on the next ask.
            if (icons.get(key) === rendering) icons.delete(key)
            return null
          })
        icon = rendering
        if (icons.size >= limit) icons.delete(icons.keys().next().value!)
      }
      icons.set(key, icon)
      return icon
    },
    /** Average color, loading it on first request. Returns null until known. */
    color(block: StudioBlock, onReady?: () => void): number | null {
      const key = blockKey(block)
      const known = colors.get(key)
      if (known !== undefined) return known
      const { signal } = renders
      void store.load(block, isFlatIcon(block.name) ? 'north' : 'up').then(
        texture => {
          if (signal.aborted || !texture || colors.has(key)) return
          colors.set(key, texture.color)
          onReady?.()
        },
        () => undefined
      )
      return null
    },
    clear() {
      renders.abort()
      renders = new AbortController()
      icons.clear()
      colors.clear()
      models.clear()
    }
  }
}

export type BlockIconCache = ReturnType<typeof createBlockIconCache>

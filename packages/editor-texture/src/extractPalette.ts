import type { TiledImage } from './sprite/tiledImage'
import { rgbToHsl } from './color'

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))

function packedToPaletteHex(packed: number): string {
  const r = (packed >>> 24) & 0xff
  const g = (packed >>> 16) & 0xff
  const b = (packed >>> 8) & 0xff
  const a = packed & 0xff
  const rgb = `#${HEX_BYTE[r]!}${HEX_BYTE[g]!}${HEX_BYTE[b]!}`
  return a === 255 ? rgb : `${rgb}${HEX_BYTE[a]!}`
}

function comparePackedHexOrder(left: number, right: number): number {
  const leftRgb = left >>> 8
  const rightRgb = right >>> 8
  if (leftRgb !== rightRgb) return leftRgb - rightRgb
  const leftA = left & 0xff
  const rightA = right & 0xff
  if (leftA === rightA) return 0
  if (leftA === 255) return -1
  if (rightA === 255) return 1
  return leftA - rightA
}

function hexToRgb(hex: string): [number, number, number] {
  const start = hex.charCodeAt(0) === 35 ? 1 : 0
  return [
    Number.parseInt(hex.slice(start, start + 2), 16),
    Number.parseInt(hex.slice(start + 2, start + 4), 16),
    Number.parseInt(hex.slice(start + 4, start + 6), 16)
  ]
}

/**
 * Sort swatches by color then darkness:
 * grays first (dark → light), then hue wheel, darker before lighter within a hue.
 */
export function sortPaletteColors(colors: string[]): string[] {
  const n = colors.length
  if (n <= 1) return [...colors]
  const hue = new Float64Array(n)
  const sat = new Float64Array(n)
  const light = new Float64Array(n)
  const gray = new Uint8Array(n)
  // A plain array keeps Array#sort (TimSort): the comparator's near-tie
  // tolerance is not transitive, so the algorithm shapes the result.
  const order: number[] = new Array(n)
  for (let i = 0; i < n; i++) {
    const [r, g, b] = hexToRgb(colors[i]!)
    const [h, s, l] = rgbToHsl(r, g, b)
    hue[i] = h * 360
    sat[i] = s
    light[i] = l
    gray[i] = s < 0.08 ? 1 : 0
    order[i] = i
  }
  order.sort((a, b) => {
    const g1 = gray[a]!
    const g2 = gray[b]!
    if (g1 !== g2) return g1 ? -1 : 1
    if (g1) return light[a]! - light[b]!
    const dh = hue[a]! - hue[b]!
    if (Math.abs(dh) > 2) return dh
    const dl = light[a]! - light[b]!
    if (Math.abs(dl) > 0.01) return dl
    return sat[b]! - sat[a]!
  })
  const sorted: string[] = new Array(n)
  for (let i = 0; i < n; i++) sorted[i] = colors[order[i]!]!
  return sorted
}

/**
 * Open-addressed flat Uint32Array table for non-zero packed RGBA keys
 * (`(r << 24) | (g << 16) | (b << 8) | a`, guaranteed non-zero since `a >= 1`).
 */
class PackedColorCounter {
  keys: Uint32Array
  counts: Uint32Array | null
  mask: number
  size = 0
  /** Keys in first-seen order; `sortPaletteColors` tolerates near ties, so input order matters. */
  readonly inserted: number[] = []
  private threshold: number

  constructor(trackCounts: boolean, initialCapacity = 256) {
    this.keys = new Uint32Array(initialCapacity)
    this.counts = trackCounts ? new Uint32Array(initialCapacity) : null
    this.mask = initialCapacity - 1
    this.threshold = (initialCapacity * 65) / 100
  }

  add(key: number): void {
    if (this.size >= this.threshold) this.grow()
    const keys = this.keys
    const mask = this.mask
    let slot = (Math.imul(key, 0x9e3779b1) >>> 0) & mask
    while (true) {
      const existing = keys[slot]!
      if (existing === 0) {
        keys[slot] = key
        if (this.counts) this.counts[slot] = 1
        this.inserted.push(key)
        this.size++
        return
      }
      if (existing === key) {
        if (this.counts) this.counts[slot] = this.counts[slot]! + 1
        return
      }
      slot = (slot + 1) & mask
    }
  }

  private grow(): void {
    const oldKeys = this.keys
    const oldCounts = this.counts
    const nextCapacity = oldKeys.length * 2
    const nextKeys = new Uint32Array(nextCapacity)
    const nextCounts = oldCounts ? new Uint32Array(nextCapacity) : null
    const nextMask = nextCapacity - 1
    for (let i = 0; i < oldKeys.length; i++) {
      const key = oldKeys[i]!
      if (key === 0) continue
      let slot = (Math.imul(key, 0x9e3779b1) >>> 0) & nextMask
      while (nextKeys[slot] !== 0) slot = (slot + 1) & nextMask
      nextKeys[slot] = key
      if (nextCounts && oldCounts) nextCounts[slot] = oldCounts[i]!
    }
    this.keys = nextKeys
    this.counts = nextCounts
    this.mask = nextMask
    this.threshold = (nextCapacity * 65) / 100
  }
}

type SampleStride = { x: number; y: number }

function sampleStride(width: number, height: number, maxSamples?: number): SampleStride {
  if (!maxSamples || maxSamples <= 0) return { x: 1, y: 1 }
  const limit = Math.max(1, Math.floor(maxSamples))
  const total = width * height
  if (total <= limit) return { x: 1, y: 1 }

  // Choose a roughly aspect-ratio-preserving grid whose sampled cell count is
  // never larger than the requested limit, even for very wide or tall images.
  const columns = Math.max(
    1,
    Math.min(width, limit, Math.floor(Math.sqrt((limit * width) / height)))
  )
  const rows = Math.max(1, Math.min(height, Math.floor(limit / columns)))
  return {
    x: Math.max(1, Math.ceil(width / columns)),
    y: Math.max(1, Math.ceil(height / rows))
  }
}

function addPixel(counter: PackedColorCounter, data: Uint8ClampedArray, index: number): void {
  const alpha = data[index + 3]!
  if (alpha === 0) return
  const key =
    ((data[index]! << 24) | (data[index + 1]! << 16) | (data[index + 2]! << 8) | alpha) >>> 0
  counter.add(key)
}

function isWorsePaletteEntry(aKey: number, aCount: number, bKey: number, bCount: number): boolean {
  if (aCount !== bCount) return aCount < bCount
  return comparePackedHexOrder(aKey, bKey) > 0
}

function finishPalette(counter: PackedColorCounter, maxColors?: number): string[] {
  const unique = counter.size
  if (unique === 0) return []
  const keys = counter.keys
  const counts = counter.counts

  let selectedKeys: Uint32Array
  let selectedCounts: Uint32Array
  if (counts && maxColors != null) {
    const limit = Math.max(0, Math.min(unique, maxColors))
    if (limit === 0) return []
    if (limit < unique) {
      const heapKeys = new Uint32Array(limit)
      const heapCounts = new Uint32Array(limit)
      let heapSize = 0
      const siftUp = (idx: number) => {
        while (idx > 0) {
          const parent = (idx - 1) >> 1
          if (
            !isWorsePaletteEntry(
              heapKeys[idx]!,
              heapCounts[idx]!,
              heapKeys[parent]!,
              heapCounts[parent]!
            )
          )
            break
          const tk = heapKeys[parent]!
          const tc = heapCounts[parent]!
          heapKeys[parent] = heapKeys[idx]!
          heapCounts[parent] = heapCounts[idx]!
          heapKeys[idx] = tk
          heapCounts[idx] = tc
          idx = parent
        }
      }
      const siftDown = (idx: number) => {
        while (true) {
          const left = (idx << 1) + 1
          if (left >= heapSize) break
          let worst = left
          const right = left + 1
          if (
            right < heapSize &&
            isWorsePaletteEntry(
              heapKeys[right]!,
              heapCounts[right]!,
              heapKeys[left]!,
              heapCounts[left]!
            )
          ) {
            worst = right
          }
          if (
            !isWorsePaletteEntry(
              heapKeys[worst]!,
              heapCounts[worst]!,
              heapKeys[idx]!,
              heapCounts[idx]!
            )
          )
            break
          const tk = heapKeys[worst]!
          const tc = heapCounts[worst]!
          heapKeys[worst] = heapKeys[idx]!
          heapCounts[worst] = heapCounts[idx]!
          heapKeys[idx] = tk
          heapCounts[idx] = tc
          idx = worst
        }
      }
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!
        if (key === 0) continue
        const count = counts[i]!
        if (heapSize < limit) {
          heapKeys[heapSize] = key
          heapCounts[heapSize] = count
          siftUp(heapSize++)
        } else if (
          count > heapCounts[0]! ||
          (count === heapCounts[0]! && comparePackedHexOrder(key, heapKeys[0]!) < 0)
        ) {
          heapKeys[0] = key
          heapCounts[0] = count
          siftDown(0)
        }
      }
      selectedKeys = heapKeys
      selectedCounts = heapCounts
    } else {
      selectedKeys = new Uint32Array(unique)
      selectedCounts = new Uint32Array(unique)
      let write = 0
      for (let i = 0; i < keys.length; i++) {
        if (keys[i] === 0) continue
        selectedKeys[write] = keys[i]!
        selectedCounts[write++] = counts[i]!
      }
    }
    // Most frequent first, like the previous count sort: the final hue sort
    // tolerates near ties, so its input order is part of the result.
    const order = Array.from(selectedKeys.keys())
    order.sort(
      (a, b) =>
        selectedCounts[b]! - selectedCounts[a]! ||
        comparePackedHexOrder(selectedKeys[a]!, selectedKeys[b]!)
    )
    selectedKeys = Uint32Array.from(order, i => selectedKeys[i]!)
  } else {
    selectedKeys = Uint32Array.from(counter.inserted)
  }

  const list: string[] = new Array(selectedKeys.length)
  for (let i = 0; i < selectedKeys.length; i++) list[i] = packedToPaletteHex(selectedKeys[i]!)
  return sortPaletteColors(list)
}

/**
 * Collect visible RGBA colors from pixel data for the texture palette.
 * When `maxColors` is set, keep the most-used colors only. `maxSamples` can
 * bound work for large images while retaining the existing exact behavior by
 * default.
 */
export function extractPalette(
  imageData: ImageData | TiledImage,
  maxColors?: number,
  maxSamples?: number
): string[] {
  const { width, height } = imageData
  const counter = new PackedColorCounter(maxColors != null)
  const stride = sampleStride(width, height, maxSamples)
  if ('get' in imageData) {
    for (let y = 0; y < height; y += stride.y)
      for (let x = 0; x < width; x += stride.x) {
        const color = imageData.get(x, y)
        const alpha = color >>> 24
        if (alpha)
          counter.add(
            ((color << 24) | ((color & 0xff00) << 8) | ((color >>> 8) & 0xff00) | alpha) >>> 0
          )
      }
    return finishPalette(counter, maxColors)
  }
  const { data } = imageData
  for (let y = 0; y < height; y += stride.y) {
    const rowBase = y * width
    for (let x = 0; x < width; x += stride.x) {
      addPixel(counter, data, (rowBase + x) << 2)
    }
  }
  return finishPalette(counter, maxColors)
}

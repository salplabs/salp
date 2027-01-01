import { createSignal, type Accessor } from '@solidjs/signals'
import { createVersionedJsonFile, type ProjectMetadataIo } from '~/project/projectMetadata'

export const TEXTURE_PALETTE_FILE = 'salp/texture-palettes.json'
export const MAX_TEXTURE_PALETTE_COLORS = 128

export type TexturePalette = {
  id: string
  name: string
  colors: string[]
}

export type TexturePaletteStore = {
  palettes: Accessor<TexturePalette[]>
  load: () => Promise<void>
  create: (name: string, colors: string[]) => Promise<TexturePalette>
  rename: (id: string, name: string) => Promise<TexturePalette>
  remove: (id: string) => Promise<void>
  reorder: (id: string, fromIndex: number, toIndex: number) => Promise<TexturePalette>
  addColor: (id: string, color: string) => Promise<{ added: boolean; palette: TexturePalette }>
  removeColor: (id: string, index: number) => Promise<TexturePalette>
  updateColor: (
    id: string,
    index: number,
    color: string
  ) => Promise<{ updated: boolean; palette: TexturePalette }>
}

const HEX_COLOR = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeTexturePaletteColor(value: string): string | null {
  const normalized = value.trim().toLowerCase()
  return HEX_COLOR.test(normalized) ? normalized : null
}

function normalizeTexturePaletteColors(colors: string[]): string[] {
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const color of colors) {
    const next = normalizeTexturePaletteColor(color)
    if (!next || seen.has(next)) continue
    seen.add(next)
    normalized.push(next)
    if (normalized.length >= MAX_TEXTURE_PALETTE_COLORS) break
  }
  return normalized
}

function normalizePaletteName(name: string): string {
  const normalized = name.trim()
  if (!normalized) throw new Error('Palette name cannot be empty.')
  return normalized
}

function paletteNameKey(name: string): string {
  return name.trim().toLocaleLowerCase()
}

function clonePalette(palette: TexturePalette): TexturePalette {
  return { ...palette, colors: [...palette.colors] }
}

function validPalette(value: unknown): value is TexturePalette {
  if (!isRecord(value)) return false
  if (typeof value.id !== 'string' || !value.id.trim()) return false
  if (typeof value.name !== 'string' || !value.name.trim()) return false
  if (!Array.isArray(value.colors) || value.colors.some(color => typeof color !== 'string'))
    return false
  return true
}

/** A palette file's entries, normalized; throws on any entry it cannot accept. */
export function decodeTexturePalettes(entries: readonly unknown[]): TexturePalette[] {
  const seenIds = new Set<string>()
  const seenNames = new Set<string>()
  const palettes: TexturePalette[] = []
  for (const value of entries) {
    if (!validPalette(value)) throw new Error(invalid('an invalid palette'))
    if (seenIds.has(value.id)) throw new Error(invalid('duplicate palette ids'))
    const name = normalizePaletteName(value.name)
    const nameKey = paletteNameKey(name)
    if (seenNames.has(nameKey)) throw new Error(invalid('duplicate palette names'))
    if (value.colors.some(color => !normalizeTexturePaletteColor(color)))
      throw new Error(invalid('an invalid color'))
    seenIds.add(value.id)
    seenNames.add(nameKey)
    palettes.push({ id: value.id, name, colors: normalizeTexturePaletteColors(value.colors) })
  }
  return palettes
}

const invalid = (problem: string) =>
  `Texture palette file contains ${problem}. Its contents were preserved.`

function makePaletteId(): string {
  const cryptoApi = globalThis.crypto as (Crypto & { randomUUID?: () => string }) | undefined
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID()
  return `palette-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

function findPalette(palettes: TexturePalette[], id: string): TexturePalette {
  const palette = palettes.find(entry => entry.id === id)
  if (!palette) throw new Error('Saved palette was not found.')
  return palette
}

function assertUniqueName(palettes: TexturePalette[], name: string, excludedId?: string): string {
  const normalized = normalizePaletteName(name)
  const key = paletteNameKey(normalized)
  if (palettes.some(palette => palette.id !== excludedId && paletteNameKey(palette.name) === key)) {
    throw new Error(`A palette named “${normalized}” already exists.`)
  }
  return normalized
}

/**
 * Saved palettes in `salp/texture-palettes.json`. A missing file has none; one
 * that cannot be read or decoded is reported and never overwritten, because
 * every change reads the file first.
 */
export function createTexturePaletteStore(
  io: ProjectMetadataIo,
  idFactory = makePaletteId
): TexturePaletteStore {
  const [palettes, setPalettes] = createSignal<TexturePalette[]>([])
  const file = createVersionedJsonFile<TexturePalette>(io, {
    label: 'Texture palette file',
    key: 'palettes',
    decode: decodeTexturePalettes
  })
  let loading: Promise<void> | null = null

  async function load(): Promise<void> {
    loading ??= file.read().then(entries => {
      setPalettes(() => entries)
    })
    try {
      await loading
    } catch (cause) {
      loading = null
      throw cause
    }
  }

  async function enqueue<T>(
    mutate: (current: TexturePalette[]) => {
      next: TexturePalette[]
      result: T
      write?: boolean
    }
  ): Promise<T> {
    let next!: TexturePalette[]
    const result = await file.update(current => {
      const changed = mutate(current)
      next = changed.next
      return { entries: next, result: changed.result, write: changed.write }
    })
    setPalettes(() => next)
    return result
  }

  return {
    palettes,
    load,
    create: (name, colors) =>
      enqueue(current => {
        const normalizedName = assertUniqueName(current, name)
        const normalizedColors = normalizeTexturePaletteColors(colors)
        if (normalizedColors.length === 0)
          throw new Error('A palette must contain at least one color.')
        const palette = { id: idFactory(), name: normalizedName, colors: normalizedColors }
        return { next: [...current, palette], result: clonePalette(palette) }
      }),
    rename: (id, name) =>
      enqueue(current => {
        const palette = findPalette(current, id)
        const normalizedName = assertUniqueName(current, name, id)
        const nextPalette = { ...palette, name: normalizedName }
        return {
          next: current.map(entry => (entry.id === id ? nextPalette : entry)),
          result: clonePalette(nextPalette)
        }
      }),
    remove: id =>
      enqueue(current => {
        findPalette(current, id)
        return { next: current.filter(entry => entry.id !== id), result: undefined }
      }),
    reorder: (id, fromIndex, toIndex) =>
      enqueue(current => {
        const palette = findPalette(current, id)
        if (
          !Number.isInteger(fromIndex) ||
          !Number.isInteger(toIndex) ||
          fromIndex < 0 ||
          fromIndex >= palette.colors.length ||
          toIndex < 0 ||
          toIndex >= palette.colors.length
        ) {
          throw new Error('Invalid palette color position.')
        }
        const colors = [...palette.colors]
        const [color] = colors.splice(fromIndex, 1)
        colors.splice(toIndex, 0, color!)
        const nextPalette = { ...palette, colors }
        return {
          next: current.map(entry => (entry.id === id ? nextPalette : entry)),
          result: clonePalette(nextPalette)
        }
      }),
    addColor: (id, color) =>
      enqueue<{ added: boolean; palette: TexturePalette }>(current => {
        const palette = findPalette(current, id)
        const normalized = normalizeTexturePaletteColor(color)
        if (!normalized) throw new Error('Invalid palette color.')
        if (palette.colors.includes(normalized)) {
          return {
            next: current,
            result: { added: false, palette: clonePalette(palette) },
            write: false
          }
        }
        if (palette.colors.length >= MAX_TEXTURE_PALETTE_COLORS) {
          throw new Error(`Palettes can contain at most ${MAX_TEXTURE_PALETTE_COLORS} colors.`)
        }
        const nextPalette = { ...palette, colors: [...palette.colors, normalized] }
        return {
          next: current.map(entry => (entry.id === id ? nextPalette : entry)),
          result: { added: true, palette: clonePalette(nextPalette) }
        }
      }),
    updateColor: (id, index, color) =>
      enqueue<{ updated: boolean; palette: TexturePalette }>(current => {
        const palette = findPalette(current, id)
        if (!Number.isInteger(index) || index < 0 || index >= palette.colors.length) {
          throw new Error('Invalid palette color position.')
        }
        const normalized = normalizeTexturePaletteColor(color)
        if (!normalized) throw new Error('Invalid palette color.')
        if (palette.colors[index] === normalized) {
          return {
            next: current,
            result: { updated: false, palette: clonePalette(palette) },
            write: false
          }
        }
        if (
          palette.colors.some((entry, entryIndex) => entryIndex !== index && entry === normalized)
        ) {
          throw new Error(`This palette already contains ${normalized}.`)
        }
        const colors = [...palette.colors]
        colors[index] = normalized
        const nextPalette = { ...palette, colors }
        return {
          next: current.map(entry => (entry.id === id ? nextPalette : entry)),
          result: { updated: true, palette: clonePalette(nextPalette) }
        }
      }),
    removeColor: (id, index) =>
      enqueue(current => {
        const palette = findPalette(current, id)
        if (!Number.isInteger(index) || index < 0 || index >= palette.colors.length) {
          throw new Error('Invalid palette color position.')
        }
        if (palette.colors.length === 1)
          throw new Error('A palette must contain at least one color.')
        const nextPalette = { ...palette, colors: palette.colors.filter((_, at) => at !== index) }
        return {
          next: current.map(entry => (entry.id === id ? nextPalette : entry)),
          result: clonePalette(nextPalette)
        }
      })
  }
}

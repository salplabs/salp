import { Cell } from '~/shared/cell'
import { extractPalette } from '@salplabs/editor-texture'
import { createEffect, createMemo, createSignal, untrack, type Accessor } from '@solidjs/signals'
import {
  packedToHex,
  packHex,
  type Sprite,
  type PackedColor
} from '@salplabs/editor-texture/sprite'
import type { TexturePalette, TexturePaletteStore } from '~/workbench/creation/texturePalettes'

type Draft = { readonly id: string; index: number; readonly color: PackedColor }

/** The saved palette last picked in each project, so new tabs open with it. */
const lastPicked = new WeakMap<TexturePaletteStore, string>()

/**
 * The studio's palette: the colors of the texture itself, or a palette saved
 * for the whole project in `salp/texture-palettes.json`. Swatches added or
 * removed while a saved palette is shown change that palette.
 */
export function createStudioPalettes(getStore: Accessor<TexturePaletteStore | null>) {
  const [textureColors, setTextureColors] = createSignal<readonly PackedColor[]>([])
  const [pickedId, setPickedId] = createSignal<string | null>(null)
  const busy = new Cell(false)
  const [error, setError] = createSignal<string | null>(null)
  const store = createMemo(getStore)
  // Each project's store loads its file once; the last palette picked there comes back.
  createEffect(store, next => {
    setPickedId(next ? (lastPicked.get(next) ?? null) : null)
    next?.load().catch(report)
  })
  const saved = createMemo<readonly TexturePalette[]>(() => store()?.palettes() ?? [])
  const active = createMemo(() => saved().find(palette => palette.id === pickedId()) ?? null)
  /**
   * Saved swatches being edited show their new colors before the palette file
   * catches up, one draft per swatch. A draft's index follows reorders.
   */
  const drafts = new Cell<readonly Draft[]>([])
  /** A reorder still being written shows in its new order right away. */
  const [moving, setMoving] = createSignal<{ id: string; colors: readonly string[] } | null>(null)
  const colors = createMemo<readonly PackedColor[]>(() => {
    const palette = active()
    if (!palette) return textureColors()
    const reordered = moving()
    const hexes = reordered?.id === palette.id ? reordered.colors : palette.colors
    const packed = hexes.flatMap(hex => packHex(hex) ?? [])
    for (const draft of drafts.value)
      if (draft.id === palette.id && draft.index < packed.length) packed[draft.index] = draft.color
    return packed
  })
  let updateTimer: ReturnType<typeof setTimeout> | undefined
  let pending: { draft: Draft; store: TexturePaletteStore } | null = null

  /** Store writes run one after another, so an edit lands after a reorder still being written. */
  let writes: Promise<unknown> = Promise.resolve()
  function serial<T>(run: () => Promise<T>): Promise<T> {
    const next = writes.then(run, run)
    writes = next.catch(() => {})
    return next
  }

  function report(cause: unknown) {
    setError(cause instanceof Error ? cause.message : String(cause))
  }

  /** Run one store change at a time and report what failed. */
  async function change(run: (store: TexturePaletteStore) => Promise<unknown>): Promise<boolean> {
    const current = untrack(store)
    if (!current) {
      setError('Project palette storage is unavailable.')
      return false
    }
    if (busy.now) return false
    busy.set(true)
    setError(null)
    try {
      // A swatch edit still waiting to be written lands first, so indexes stay right.
      await flush()
      await serial(() => run(current))
      return true
    } catch (cause) {
      report(cause)
      return false
    } finally {
      busy.set(false)
    }
  }

  function pick(id: string | null) {
    const current = untrack(store)
    const next = id && untrack(saved).some(palette => palette.id === id) ? id : null
    setPickedId(next)
    setError(null)
    if (!current) return
    if (next) lastPicked.set(current, next)
    else lastPicked.delete(current)
  }

  /** Write the pending swatch color now; a picker drag writes once it pauses. */
  async function flush() {
    clearTimeout(updateTimer)
    if (!pending) return
    const { draft, store } = pending
    pending = null
    // Reorders queued later change the displayed index while this edit waits.
    const at = draft.index
    try {
      await serial(() => store.updateColor(draft.id, at, packedToHex(draft.color)))
      setError(null)
    } catch (cause) {
      report(cause)
    } finally {
      drafts.set(drafts.now.filter(other => other !== draft))
    }
  }

  function moveDrafts(id: string, from: number, to: number) {
    for (const draft of drafts.now)
      if (draft.id === id) draft.index = movedIndex(draft.index, from, to)
    if (drafts.now.length) drafts.set([...drafts.now])
  }

  return {
    reset(next: Sprite) {
      const image = next.cels.values().next().value?.image
      const colors = image ? extractPalette(image, 64, 65_536) : []
      // A new or near-empty texture starts from a general-purpose ramp palette.
      setTextureColors(
        (colors.length > 1 ? colors : STARTER_PALETTE).flatMap(hex => packHex(hex) ?? [])
      )
    },
    available: () => !!store(),
    saved,
    active,
    colors,
    busy: () => busy.value,
    error,
    pick,
    add(color: PackedColor) {
      const palette = untrack(active)
      if (!palette) {
        const current = untrack(textureColors)
        if (!current.includes(color >>> 0)) setTextureColors([...current, color >>> 0])
        return
      }
      void change(async store => {
        const result = await store.addColor(palette.id, packedToHex(color))
        if (!result.added) setError(`${palette.name} already contains ${packedToHex(color)}.`)
      })
    },
    remove(index: number) {
      const palette = untrack(active)
      if (!palette) {
        setTextureColors(untrack(textureColors).filter((_, at) => at !== index))
        return
      }
      void change(store => store.removeColor(palette.id, index))
    },
    /**
     * Move a swatch, which reorders the ramp shading ink steps along. Returns
     * `false` when the move is refused (a saved palette while busy); for a saved
     * palette, otherwise a promise of whether the file took it. The new order
     * shows right away.
     */
    move(from: number, to: number): boolean | Promise<boolean> {
      const palette = untrack(active)
      if (!palette) {
        const next = [...untrack(textureColors)]
        const [color] = next.splice(from, 1)
        if (color === undefined) return false
        next.splice(to, 0, color)
        setTextureColors(next)
        return true
      }
      if (!untrack(store) || busy.now) return false
      // A swatch edit waiting to be written queues ahead of the reorder, at its current index.
      void flush()
      const shown = [...palette.colors]
      const [hex] = shown.splice(from, 1)
      if (hex === undefined) return false
      shown.splice(to, 0, hex)
      setMoving({ id: palette.id, colors: shown })
      // Drafts are shown in the new order; their writes keep the index the file has when they run.
      moveDrafts(palette.id, from, to)
      return change(store => store.reorder(palette.id, from, to)).then(moved => {
        setMoving(null)
        // The file kept its order; drafts go back to where its swatches are.
        if (!moved) moveDrafts(palette.id, to, from)
        return moved
      })
    },
    /** Change one swatch's color in place, keeping its position in the ramp. */
    update(index: number, color: PackedColor) {
      const palette = untrack(active)
      if (!palette) {
        const next = [...untrack(textureColors)]
        if (index >= next.length) return
        next[index] = color >>> 0
        setTextureColors(next)
        return
      }
      // A pending write for another swatch lands now instead of being replaced; its draft stays until then.
      if (pending && (pending.draft.id !== palette.id || pending.draft.index !== index))
        void flush()
      const current = untrack(getStore)
      if (!current) return
      const draft: Draft = { id: palette.id, index, color: color >>> 0 }
      drafts.set([
        ...drafts.now.filter(other => other.id !== palette.id || other.index !== index),
        draft
      ])
      pending = { draft, store: current }
      clearTimeout(updateTimer)
      updateTimer = setTimeout(() => void flush(), 150)
    },
    flush,
    /** Save the colors shown now as a new project palette and show it. */
    create: (name: string) =>
      change(async store => {
        const created = await store.create(name, untrack(colors).map(packedToHex))
        lastPicked.set(store, created.id)
        setPickedId(created.id)
      }),
    rename: (name: string) => {
      const palette = untrack(active)
      return palette ? change(store => store.rename(palette.id, name)) : Promise.resolve(false)
    },
    deletePalette: () => {
      const palette = untrack(active)
      return palette
        ? change(async store => {
            await store.remove(palette.id)
            pick(null)
          })
        : Promise.resolve(false)
    }
  }
}

/** Where the swatch at `index` ends up when the one at `from` moves to `to`. */
export function movedIndex(index: number, from: number, to: number): number {
  if (index === from) return to
  if (from < index && index <= to) return index - 1
  if (to <= index && index < from) return index + 1
  return index
}

/** Ramps of earth, foliage, stone, water, ore and skin tones for blank textures. */
const STARTER_PALETTE = [
  '#14100e',
  '#2b211c',
  '#4a3628',
  '#6e4f35',
  '#94704a',
  '#bf9a66',
  '#1c2a14',
  '#2f4a1f',
  '#46702b',
  '#62963a',
  '#86bd4f',
  '#b5de7a',
  '#18181c',
  '#2e2e35',
  '#4a4a55',
  '#6b6b78',
  '#9393a0',
  '#c4c4cc',
  '#0f1b33',
  '#1d3561',
  '#2c5797',
  '#3f80c9',
  '#6cb0e8',
  '#b4e0fa',
  '#2b0f4a',
  '#4e1d86',
  '#7b3fd1',
  '#a874f0',
  '#d3b5ff',
  '#f3e6ff',
  '#3d1410',
  '#7a241a',
  '#b83a26',
  '#e0633a',
  '#f29a5c',
  '#fbd09a',
  '#5c3d00',
  '#9a6c00',
  '#d9a400',
  '#f5d33d',
  '#fff08f',
  '#ffffff'
]

export function cssColor(color: PackedColor): string {
  return `rgba(${color & 0xff},${(color >>> 8) & 0xff},${(color >>> 16) & 0xff},${((color >>> 24) / 255).toFixed(3)})`
}

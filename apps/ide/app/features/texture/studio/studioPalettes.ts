import { createEffect, createMemo, createSignal, untrack, type Accessor } from '@solidjs/signals'
import { packedToHex, packHex, type PackedColor } from '@salplabs/editor-texture/sprite'
import type { TexturePalette, TexturePaletteStore } from '~/shared/assets/texturePalettes'

type Draft = { readonly id: string; index: number; readonly color: PackedColor }

/** The saved palette last picked in each project, so new tabs open with it. */
const lastPicked = new WeakMap<TexturePaletteStore, string>()

/**
 * The studio's palette: the colors of the texture itself, or a palette saved
 * for the whole project in `salp/texture-palettes.json`. Swatches added or
 * removed while a saved palette is shown change that palette.
 */
export function createStudioPalettes(options: {
  store(): TexturePaletteStore | null
  /** Colors found in the texture, shown when no saved palette is picked. */
  textureColors: Accessor<readonly PackedColor[]>
  setTextureColors(colors: readonly PackedColor[]): void
}) {
  const [pickedId, setPickedId] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const store = createMemo(() => options.store())
  // Each project's store loads its file once; the last palette picked there comes back.
  createEffect(store, next => {
    setPickedId(next ? (lastPicked.get(next) ?? null) : null)
    next?.load().catch(report)
  })
  const saved = createMemo<readonly TexturePalette[]>(() => store()?.palettes[0]() ?? [])
  const active = createMemo(() => saved().find(palette => palette.id === pickedId()) ?? null)
  /**
   * Saved swatches being edited show their new colors before the palette file
   * catches up, one draft per swatch. A draft's index follows reorders.
   */
  const [drafts, setDrafts] = createSignal<readonly Draft[]>([])
  /** The drafts as of now; signal reads stay stale until settled. */
  let draftList: readonly Draft[] = []
  const changeDrafts = (next: readonly Draft[]) => setDrafts((draftList = next))
  /** A reorder still being written shows in its new order right away. */
  const [moving, setMoving] = createSignal<{ id: string; colors: readonly string[] } | null>(null)
  const colors = createMemo<readonly PackedColor[]>(() => {
    const palette = active()
    if (!palette) return options.textureColors()
    const reordered = moving()
    const hexes = reordered?.id === palette.id ? reordered.colors : palette.colors
    const packed = hexes.flatMap(hex => packHex(hex) ?? [])
    for (const draft of drafts())
      if (draft.id === palette.id && draft.index < packed.length) packed[draft.index] = draft.color
    return packed
  })
  let updateTimer: ReturnType<typeof setTimeout> | undefined
  /** The swatch whose write `flushUpdate` holds. */
  let pendingSwatch: Draft | null = null
  let flushUpdate: (() => Promise<void>) | null = null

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

  /** A store change is running, as plain state: the `busy` signal reads stale until settled. */
  let changing = false

  /** Run one store change at a time and report what failed. */
  async function change(run: (store: TexturePaletteStore) => Promise<unknown>): Promise<boolean> {
    const current = untrack(store)
    if (!current) {
      setError('Project palette storage is unavailable.')
      return false
    }
    if (changing) return false
    changing = true
    setBusy(true)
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
      changing = false
      setBusy(false)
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
    const run = flushUpdate
    flushUpdate = null
    await run?.()
  }

  return {
    available: () => !!store(),
    saved,
    active,
    colors,
    busy,
    error,
    pick,
    add(color: PackedColor) {
      const palette = untrack(active)
      if (!palette) {
        const current = untrack(options.textureColors)
        if (!current.includes(color >>> 0)) options.setTextureColors([...current, color >>> 0])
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
        options.setTextureColors(untrack(options.textureColors).filter((_, at) => at !== index))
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
        const next = [...untrack(options.textureColors)]
        const [color] = next.splice(from, 1)
        if (color === undefined) return false
        next.splice(to, 0, color)
        options.setTextureColors(next)
        return true
      }
      if (!untrack(store) || changing) return false
      // A swatch edit waiting to be written queues ahead of the reorder, at its current index.
      void flush()
      // No other reorder is being written (they wait for `changing`), so the file's order is current.
      const shown = [...palette.colors]
      const [hex] = shown.splice(from, 1)
      if (hex === undefined) return false
      shown.splice(to, 0, hex)
      setMoving({ id: palette.id, colors: shown })
      // Drafts are shown in the new order; their writes keep the index the file has when they run.
      for (const draft of draftList)
        if (draft.id === palette.id) draft.index = movedIndex(draft.index, from, to)
      changeDrafts([...draftList])
      return change(store => store.reorder(palette.id, from, to)).then(moved => {
        setMoving(null)
        // The file kept its order; drafts go back to where its swatches are.
        if (!moved) {
          for (const draft of draftList)
            if (draft.id === palette.id) draft.index = movedIndex(draft.index, to, from)
          changeDrafts([...draftList])
        }
        return moved
      })
    },
    /** Change one swatch's color in place, keeping its position in the ramp. */
    update(index: number, color: PackedColor) {
      const palette = untrack(active)
      if (!palette) {
        const next = [...untrack(options.textureColors)]
        if (index >= next.length) return
        next[index] = color >>> 0
        options.setTextureColors(next)
        return
      }
      // A pending write for another swatch lands now instead of being replaced; its draft stays until then.
      if (flushUpdate && (pendingSwatch?.id !== palette.id || pendingSwatch.index !== index))
        void flush()
      const draft: Draft = { id: palette.id, index, color: color >>> 0 }
      changeDrafts([
        ...draftList.filter(other => other.id !== palette.id || other.index !== index),
        draft
      ])
      pendingSwatch = draft
      clearTimeout(updateTimer)
      const store = untrack(options.store)
      flushUpdate = async () => {
        if (!store) return
        // The index as the file will have it when this write runs: it queues after
        // any reorder already queued, and before any reorder queued later.
        const at = draft.index
        try {
          await serial(() => store.updateColor(draft.id, at, packedToHex(color)))
          setError(null)
        } catch (cause) {
          report(cause)
        } finally {
          // A newer edit of the same swatch replaced this draft and keeps showing.
          changeDrafts(draftList.filter(other => other !== draft))
          if (pendingSwatch === draft) pendingSwatch = null
        }
      }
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

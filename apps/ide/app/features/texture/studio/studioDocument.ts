import { createStudioFlipbook } from './studioFlipbook'
import { Cell } from '~/shared/cell'
import { createLayerWriter, type LayerSource } from './studioLayerWriter'
import { createEffect, createSignal, untrack } from '@solidjs/signals'
import { makeImageData } from '@salplabs/asset-source/imageData'
import { resolveFlipbookForTexture, type ResolvedFlipbook } from '@salplabs/editor-texture'
import { valueOf } from '@salplabs/json-source/tape'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  decodeLayerFile,
  matchesFlatTexture,
  packRgba,
  spriteStripRegions,
  resizeOffset,
  spriteFromTexture,
  spriteNeedsLayerFile,
  spriteToStrip,
  SpriteDocument,
  type Gesture,
  type LayerEncodings,
  type Sprite,
  type SpriteChange
} from '@salplabs/editor-texture/sprite'
import { layerFilePathFor } from '~/workbench/editor/studioFiles'
import { decodeImageBytes, imageDataToPngBytes } from '~/shared/image/imageCodec'
import { StudioDelta, StudioSnapshot } from '../model/texturePixels'
import { isNotFound } from '~/files/notFound'
import { isOpenedFilePath } from '~/files/openedFiles'
import type { ImageEditContext } from '~/workbench/preview/previewContext'
import type { ResizedMap, TextureResource, TextureResourceState } from '../textureEditorResource'

type StudioDocumentOptions = {
  path(): string
  context(): ImageEditContext | null
  resource(): TextureResource | undefined
  /** A different document replaced the current one (load, external edit). */
  replaced(sprite: Sprite): void
  /** Pixels or structure changed by undo or redo. */
  changed(change: SpriteChange): void
  /** End open gestures before the document is retained, stepped or replaced. */
  settle(): void
}

type Retained = {
  resourceRevision: number
  document: SpriteDocument
  layerSource: LayerSource
}

/**
 * Layers and studio history outlive the pane: a tab switch or remount picks
 * the document up again while the resource still holds the pixels it wrote.
 */
const retained = new WeakMap<object, Retained>()

/**
 * The studio's document part: owns the `SpriteDocument`, loads it from the
 * texture resource and writes every gesture back as one resource commit.
 *
 * The resource stays the file's source of truth and the IDE's undo history.
 * Each commit carries a revision token; when Undo or Redo brings back a token
 * this document committed, it steps its own history (layers and frames
 * intact) instead of reloading. Any other change (an agent edit, revert, a
 * reload from disk) rebuilds the document from the file's pixels.
 */
export function createStudioDocument(options: StudioDocumentOptions) {
  const [document, setDocument] = createSignal<SpriteDocument | null>(null, { equals: false })
  const animation = createStudioFlipbook(options, document)
  const flipbook = animation.read
  const [error, setError] = createSignal<string | null>(null)
  const loading = new Cell(true)
  const layers = createLayerWriter(() => untrack(document)?.busy ?? false)
  let publishing = false
  let layerSource: LayerSource = { encodings: new WeakMap() }
  let disposed = false
  /** A texture-set resize is being written; nothing else may change the document. */
  let resizing = 0
  /** The layer file is being matched to the loaded pixels; edits wait for it. */
  let restoring = false
  const [busy, setBusy] = createSignal(false)
  /** Last submitted revision, including edits still in the resource queue. */
  let lastStrip: TextureResourceState | null = null

  function install(next: SpriteDocument, source: LayerSource) {
    layerSource = source
    setDocument(next)
    animation.install(next.sprite)
    options.replaced(next.sprite)
  }

  function adopt(state: TextureResourceState, layout: ResolvedFlipbook | null) {
    const { width, height, data } = state.imageData
    const exact =
      layout && (!layout.heuristic || isBlockTexture(options.path())) ? layout.layout : null
    const next = new SpriteDocument(spriteFromTexture(width, height, data, exact), {
      contentRevision: state.contentRevision,
      discardUndoBefore: options.resource()?.discardUndoBefore,
      acceptStructure: layerFileRule(options.path(), options.resource())
    })
    publishing = false
    lastStrip = state
    if (bound) layers.cancel(bound)
    install(next, { encodings: new WeakMap() })
  }

  /** The resource the document is bound to; a texture set rebinds it per map. */
  let bound: TextureResource | undefined
  /** Bumped per bind, so a slow load for a map left behind is dropped. */
  let generation = 0

  function retain(resource: TextureResource | undefined) {
    const current = untrack(document)
    // The temporary flat document has not checked whether its layers are safe to edit.
    if (resource && current && !loading.now && !restoring)
      retained.set(resource, {
        resourceRevision: resource.revision.value,
        document: current,
        layerSource
      })
  }

  async function load() {
    const resource = options.resource()
    const context = options.context()
    const bind = ++generation
    publishing = false
    restoring = false
    const stale = () => disposed || bind !== generation
    loading.set(true)
    setError(null)
    if (!resource || !context) {
      setError('Image editor is not available.')
      loading.set(false)
      return
    }
    try {
      const path = options.path()
      const loaded = await resource.ensureLoaded().catch(() => false)
      if (stale()) return
      let bytes: Uint8Array | null = null
      if (!loaded && !resource.value.value) {
        bytes = await context.readBytes(path)
        if (stale()) return
        if (bytes.length) await resource.load(bytes)
        else {
          // A new, empty texture file opens as an unsaved blank 16×16 canvas.
          // The empty file stays the baseline, so saving is not a conflict.
          const blank = await imageDataToPngBytes(makeImageData(BLANK_SIZE, BLANK_SIZE))
          if (stale()) return
          await resource.restoreDraft(blank, bytes, bytes)
          bytes = blank
        }
      }
      if (stale()) return
      let state = resource.value.value
      if (!state) {
        bytes ??= await context.readBytes(path)
        const imageData = await decodeImageBytes(path, bytes)
        state = { imageData }
      }
      if (stale()) return
      const kept = retained.get(resource)
      retained.delete(resource)
      if (
        kept &&
        kept.document.contentRevision === (state.contentRevision ?? 0) &&
        (kept.document.contentRevision ||
          (kept.resourceRevision === resource.revision.value && showsPixels(kept.document, state)))
      ) {
        lastStrip = state
        install(kept.document, kept.layerSource)
        loading.set(false)
        void resolveFlipbook(state)
        return
      }
      // Layers first: a layer file already knows the frames, so flipbook
      // metadata only splits the strip when there is none. Edits wait for it
      // (the studio stays loading): a stroke on the flat document would keep
      // the layers from coming back, and the next save would orphan the file.
      restoring = true
      let restored = false
      try {
        for (;;) {
          adopt(state, null)
          restored = await restoreLayers(state)
          if (stale()) return
          // Reloads can replace the buffer without changing its revision.
          const latest = resource.value.value
          if (!latest || latest.imageData === state.imageData) break
          state = latest
        }
      } finally {
        if (!stale()) {
          restoring = false
          loading.set(false)
        }
      }
      if (!stale()) void resolveFlipbook(state, !restored)
    } catch (cause) {
      if (stale()) return
      setError(cause instanceof Error ? cause.message : String(cause))
      loading.set(false)
    }
  }

  /**
   * Bring back layers from the texture's layer file, if it has one that still
   * matches the texture's pixels. Returns whether layers were restored.
   */
  async function restoreLayers(state: TextureResourceState): Promise<boolean> {
    const context = options.context()
    const resource = options.resource()
    if (!context?.readText || !resource || isOpenedFilePath(options.path())) return false
    const path = layerFilePathFor(options.path())
    const bind = generation
    const active = () =>
      !disposed &&
      bind === generation &&
      bound === resource &&
      resource.value.value?.imageData === state.imageData
    let source: string
    try {
      source = await context.readText(path)
    } catch (cause) {
      if (active()) resource.setRejectedLayers(isNotFound(cause) ? null : { reason: 'unreadable' })
      return false
    }
    // A reverted, never-saved draft still has an empty workspace document.
    // An empty file observed on disk is a real (invalid) layer file.
    if (source === '' && resource.layerDocument.value?.observedDisk() === null) {
      if (active()) resource.setRejectedLayers(null)
      return false
    }
    const { width, height, data } = state.imageData
    const encodings: LayerEncodings = new WeakMap()
    let mismatch = false
    const sprite = await decodeLayerFile(source, { width, height, rgba: data }, encodings, () => {
      mismatch = true
    })
    if (!active()) return false
    resource.setRejectedLayers(
      sprite ? null : { source, reason: mismatch ? 'mismatch' : 'invalid' }
    )
    const current = untrack(document)
    // Painting already started on the flat document (a gesture may be open, which
    // hides it from canUndo); replacing it now would drop that work.
    if (!sprite || !current || current.busy || current.canUndo || current.canRedo) return false
    // Keep the file's resource open so later edits update it.
    resource.setLayerDocument(path)
    const next = new SpriteDocument(sprite, {
      contentRevision: state.contentRevision,
      discardUndoBefore: resource.discardUndoBefore
    })
    install(next, { encodings, original: { token: next.contentRevision, source } })
    return true
  }

  /** Flipbook metadata is optional; it splits the strip once it arrives, if nothing was painted. */
  async function resolveFlipbook(state: TextureResourceState, split = true) {
    const context = options.context()
    const resource = bound
    if (!context?.readText) return
    try {
      const { width, height } = state.imageData
      const result = await resolveFlipbookForTexture(options.path(), width, height, {
        readText: context.readText,
        parseJsonc: context.parseJsonc,
        readOpenJson: jsonPath => {
          const open = resource?.flipbookDocument.value
          if (open && open.sourcePaths?.some(p => sameDocumentPath(p, jsonPath)))
            return valueOf(open.document, open.document)
          return undefined
        },
        requestLightningFind: context.requestLightningFind
      })
      if (disposed || bound !== resource) return
      animation.resolve(result.active)
      const current = untrack(document)
      // Only a plain, untouched document is re-split; layers or frames came
      // from the layer file or a kept document and are already right.
      const pristine =
        current &&
        !current.busy &&
        !current.canUndo &&
        !current.canRedo &&
        current.sprite.layers.length === 1 &&
        current.sprite.frames.length === 1
      const trusted = result.active && (!result.active.heuristic || isBlockTexture(options.path()))
      if (split && trusted && pristine && (result.active?.layout.slotCount ?? 0) > 1)
        adopt(options.resource()?.value.value ?? state, result.active)
    } catch {
      // A missing or broken flipbook file leaves the texture as one frame.
    }
  }

  /** Write the document's pixels to the resource as one undoable commit. */
  function commit(change?: SpriteChange) {
    const current = untrack(document)
    const resource = options.resource()
    const state = resource?.value.value
    if (!current || !resource || !state) return
    const token = current.contentRevision
    const previous = lastStrip
    const regions =
      change &&
      !change.structure &&
      previous &&
      (previous.contentRevision ?? 0) === current.previousContentRevision
        ? spriteStripRegions(current.sprite, change)
        : null
    if (previous && regions) {
      lastStrip = new StudioDelta(previous, regions, token)
    } else {
      const strip = spriteToStrip(current.sprite)
      lastStrip = new StudioSnapshot(makeImageData(strip.width, strip.height, strip.rgba), token)
    }
    publishing = true
    // A failed write shows up as an error of the resource.
    resource.commit(lastStrip).catch(() => {})
    layers.write(resource, current, options.path(), layerSource)
    animation.sync()
  }

  /**
   * Resize the canvas in the document, keeping its layers, while `write`
   * publishes the resized pixels along with other files (a texture set's other
   * maps). Uncovered space on the bottom layer takes `padding`. The resize is
   * one document step and one resource commit, so Undo steps both back.
   */
  async function resizeAlongside(
    width: number,
    height: number,
    anchor: { x: number; y: number },
    padding: readonly [number, number, number, number],
    write: (resized: ResizedMap) => Promise<boolean>
  ): Promise<boolean> {
    const current = untrack(document)
    const resource = options.resource()
    if (!current || !resource || loading.now) return false
    options.settle()
    const before = current.sprite
    const gesture = current.begin('Resize canvas')
    if (!gesture.apply({ kind: 'resizeCanvas', width, height, anchor })) {
      gesture.cancel()
      return false
    }
    padUncovered(gesture, before, width, height, anchor, packRgba(...padding))
    // Keep the resize provisional. Committing it would evict earlier undo
    // steps even if the texture set never publishes this map.
    const strip = spriteToStrip(gesture.sprite)
    const mine = gesture.contentRevision
    resizing = mine
    setError(null)
    setBusy(true)
    try {
      const written = await write({
        resource,
        imageData: makeImageData(strip.width, strip.height, strip.rgba),
        contentRevision: mine
      }).catch(cause => {
        if (current === untrack(document) && bound === resource)
          setError(cause instanceof Error ? cause.message : String(cause))
        return false
      })
      // A partial failure can still have published this map.
      if (!written && resource.value.value?.contentRevision !== mine) return false
      const change = gesture.commit()
      if (!change) return false
      if (current !== untrack(document) || bound !== resource) return true
      publishing = false
      options.changed(change)
      setDocument(current)
      lastStrip = resource.value.value
      layers.write(resource, current, options.path(), layerSource)
      return true
    } finally {
      if (current.busy) gesture.cancel()
      resizing = 0
      setBusy(false)
    }
  }

  // Bind to the resource, and rebind when a texture set switches maps.
  createEffect(options.resource, next =>
    untrack(() => {
      if (next === bound || disposed) return
      if (bound) options.settle()
      layers.release()
      retain(bound)
      bound = next
      lastStrip = null
      layers.bind(next)
      animation.reset()
      void load()
    })
  )

  function showsPixels(current: SpriteDocument, state: TextureResourceState): boolean {
    const strip = spriteToStrip(current.sprite)
    const { width, height, data } = state.imageData
    return strip.width === width && strip.height === height && matchesFlatTexture(strip.rgba, data)
  }

  // Follow the resource: our own echoes, history steps, or a new file.
  createEffect(
    () => ({ resource: options.resource(), state: options.resource()?.value.value }),
    ({ resource, state }) =>
      untrack(() => {
        const current = document()
        if (!state || !current || disposed || loading.now || resource !== bound) return
        const revision = state.contentRevision ?? 0
        if (resizing && revision === resizing) return
        if (
          revision === current.contentRevision &&
          (revision !== 0 || lastStrip?.imageData.data === state.imageData.data)
        ) {
          publishing = false
          // Keep the exact resource identity for the next history transition.
          lastStrip = state
          return
        }
        // Queued edits can publish intermediate revisions whose sprite steps
        // were already evicted. They are echoes, not history requests.
        if (publishing && revision > 0 && revision < current.contentRevision) return
        // A drag or color filter preview belongs to the document as it was.
        options.settle()
        // One resource step can span several document steps: past its limit
        // the texture history folds the oldest steps after the save into one.
        if (
          // Only undo leaves redo history at revision zero. A revert or reload
          // can replace layers even when the flattened pixels look identical.
          (revision !== 0 || resource?.history.canRedo) &&
          current.moveTo(revision, options.changed) &&
          (revision !== 0 || showsPixels(current, state))
        ) {
          lastStrip = state
          setDocument(current)
          layers.write(resource, current, options.path(), layerSource)
          animation.sync()
          return
        }
        adopt(state, flipbook())
        // A revert brings the layer file back with the pixels; keep its layers
        // instead of flattening them (and later overwriting the file). Edits wait.
        const bind = generation
        restoring = true
        void restoreLayers(state)
          .catch(() => false)
          .finally(() => {
            if (bind === generation && resource?.value.value?.imageData === state.imageData)
              restoring = false
          })
      }),
    { defer: true }
  )

  return {
    document,
    /** Reads the texture again after an error. */
    load,
    flipbook,
    error,
    loading: () => loading.value,
    commit,
    editFlipbook: animation.edit,
    registerFlipbook: animation.register,
    resizeAlongside,
    /** A texture-set resize is being written; strokes, edits and history wait for it. */
    resizing: () => resizing !== 0,
    /** The layer file is still being matched; strokes and edits wait for it. */
    restoring: () => restoring,
    busy,
    undo: () => options.resource()?.undo(),
    redo: () => options.resource()?.redo(),
    hasPendingEdits: () => layers.hasPendingEdits(bound) || animation.hasPendingEdits(),
    flush: async () => {
      await layers.flush()
      await animation.flush()
      await options.resource()?.flush()
    },
    dispose() {
      retain(bound)
      disposed = true
      animation.reset()
      lastStrip = null
      layers.release()
    }
  }
}

/**
 * Whether a sprite can be saved, as some need a layer file and not every texture can have one.
 * It stands outside the studio because the document keeps it after the studio closed.
 */
function layerFileRule(path: string, resource: TextureResource | undefined) {
  const loose = isOpenedFilePath(path)
  return (sprite: Sprite) =>
    (!loose && !resource?.rejectedLayers()) || !spriteNeedsLayerFile(sprite)
}

const BLANK_SIZE = 16
/** Fill the space a canvas resize uncovered on the bottom layer, in every frame. */
function padUncovered(
  gesture: Gesture,
  before: Sprite,
  width: number,
  height: number,
  anchor: { x: number; y: number },
  color: number
) {
  if (color === 0) return
  const x = resizeOffset(width, before.width, anchor.x)
  const y = resizeOffset(height, before.height, anchor.y)
  const left = Math.max(0, x)
  const top = Math.max(0, y)
  const right = Math.min(width, x + before.width)
  const bottomEdge = Math.min(height, y + before.height)
  const rects =
    right <= left || bottomEdge <= top
      ? [{ x: 0, y: 0, width, height }]
      : [
          { x: 0, y: 0, width, height: top },
          { x: 0, y: bottomEdge, width, height: height - bottomEdge },
          { x: 0, y: top, width: left, height: bottomEdge - top },
          { x: right, y: top, width: width - right, height: bottomEdge - top }
        ].filter(rect => rect.width > 0 && rect.height > 0)
  if (!rects.length) return
  // The space is empty on every layer, so the lowest one that takes pixels holds it.
  // Without one (all locked or reference layers), a new bottom layer does.
  let target = gesture.sprite.layers.find(layer => layer.kind === 'pixel' && !layer.locked)
  if (!target) {
    if (!gesture.apply({ kind: 'addLayer', index: 0, name: 'Padding' })) return
    target = gesture.sprite.layers[0]
  }
  if (!target) return
  for (const frame of gesture.sprite.frames) {
    const pixels = gesture.pixels(target.id, frame.id)
    if (!pixels) continue
    for (const rect of rects) pixels.fillRect(rect, color)
  }
}

/** Block textures are the ones flipbooks animate, so their strips split into frames even without an entry yet. */
function isBlockTexture(path: string): boolean {
  return /(^|\/)textures\/blocks\//.test(path.replace(/\\/g, '/'))
}

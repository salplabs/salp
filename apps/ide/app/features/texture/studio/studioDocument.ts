import { createEffect, createSignal, untrack } from '@solidjs/signals'
import { makeImageData } from '@salplabs/asset-source/imageData'
import { resolveFlipbookForTexture, type ResolvedFlipbook } from '@salplabs/editor-texture'
import { flipbookJsonPathFor, type FlipbookEntry } from '@salplabs/editor-texture/flipbook-file'
import { valueOf } from '@salplabs/json-source/tape'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { appendFlipbookEntryChanges, updateFlipbookEntryChanges } from '../flipbookDocument'
import {
  decodeLayerFile,
  encodeLayerFile,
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
import { layerFilePathFor } from '~/utils/studioFiles'
import {
  decodeImageBytes,
  extensionOf,
  imageBytesToPreviewUrl,
  imageDataToPngBytes
} from '~/shared/image/imageCodec'
import { encodeTextureFile } from '../textureEncode'
import { StudioDelta, StudioSnapshot } from '../model/texturePixels'
import { isNotFound } from '~/utils/notFound'
import { isOpenedFilePath } from '~/utils/openedFiles'
import type { ImageEditContext } from '~/shared/preview/previewContext'
import type { ResizedMap, TextureResource, TextureResourceState } from '../textureEditorResource'

type StudioDocumentOptions = {
  path(): string
  context(): ImageEditContext | null
  resource(): TextureResource | undefined
  /** The tab thumbnail follows the saved pixels. */
  previewUpdated(objectUrl: string): void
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
  token: number
  undoTokens: number[]
  redoTokens: number[]
  layerEncodings: LayerEncodings
  loadedLayers: LoadedLayers | null
}

/** A layer file's text and the document revision it was read as. */
type LoadedLayers = { readonly token: number; readonly source: string }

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
  const [flipbook, setFlipbook] = createSignal<ResolvedFlipbook | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [loading, setLoading] = createSignal(true)
  let token = 0
  let publishing = false
  /** Frame ids in strip order when `flipbook_textures.json` last matched them. */
  let flipbookFrames: readonly string[] | null = null
  let undoTokens: number[] = []
  let redoTokens: number[] = []
  let layerEncodings: LayerEncodings = new WeakMap()
  /** Undo back to the loaded document writes the file's own text, whatever its format version. */
  let loadedLayers: LoadedLayers | null = null
  let previewUrl: string | null = null
  let previewJob: AbortController | undefined
  let previewTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  /** A texture-set resize is being written; nothing else may change the document. */
  let resizing = 0
  /** The layer file is being matched to the loaded pixels; edits wait for it. */
  let restoring = false
  const [busy, setBusy] = createSignal(false)
  /** Last submitted revision, including edits still in the resource queue. */
  let lastStrip: TextureResourceState | null = null

  function adopt(state: TextureResourceState, layout: ResolvedFlipbook | null) {
    const { width, height, data } = state.imageData
    const exact =
      layout && (!layout.heuristic || isBlockTexture(options.path())) ? layout.layout : null
    const next = new SpriteDocument(spriteFromTexture(width, height, data, exact), {
      acceptStructure: layerFileRule(options.path(), options.resource())
    })
    publishing = false
    token = state.contentRevision ?? 0
    undoTokens = []
    redoTokens = []
    layerEncodings = new WeakMap()
    loadedLayers = null
    lastStrip = state
    if (bound) cancelPendingLayers(bound)
    setDocument(next)
    flipbookFrames = next.sprite.frames.map(frame => frame.id)
    options.replaced(next.sprite)
  }

  /** The resource the document is bound to; a texture set rebinds it per map. */
  let bound: TextureResource | undefined
  /** Bumped per bind, so a slow load for a map left behind is dropped. */
  let generation = 0
  /** Loading, as plain state: signal reads stay stale until settled. */
  let pending = true

  function retain(resource: TextureResource | undefined) {
    const current = untrack(document)
    // The temporary flat document has not checked whether its layers are safe to edit.
    if (resource && current && !pending && !restoring)
      retained.set(resource, {
        resourceRevision: resource.revision.value,
        document: current,
        token,
        undoTokens,
        redoTokens,
        layerEncodings,
        loadedLayers
      })
  }

  async function load() {
    const resource = options.resource()
    const context = options.context()
    const bind = ++generation
    publishing = false
    restoring = false
    const stale = () => disposed || bind !== generation
    pending = true
    setLoading(true)
    setError(null)
    if (!resource || !context) {
      setError('Image editor is not available.')
      setLoading(false)
      pending = false
      return
    }
    try {
      const loaded = await resource.ensureLoaded().catch(() => false)
      let bytes: Uint8Array | null = null
      if (!loaded && !resource.value.value) {
        bytes = await context.readBytes(options.path())
        if (bytes.length) await resource.load(bytes)
        else {
          // A new, empty texture file opens as an unsaved blank 16×16 canvas.
          // The empty file stays the baseline, so saving is not a conflict.
          const blank = await imageDataToPngBytes(makeImageData(BLANK_SIZE, BLANK_SIZE))
          await resource.restoreDraft(blank, bytes, bytes)
          bytes = blank
        }
      }
      let state = resource.value.value
      if (!state) {
        bytes ??= await context.readBytes(options.path())
        const imageData = await decodeImageBytes(options.path(), bytes)
        state = { imageData }
      }
      if (stale()) return
      const kept = retained.get(resource)
      retained.delete(resource)
      if (
        kept &&
        kept.token === (state.contentRevision ?? 0) &&
        (kept.token ||
          (kept.resourceRevision === resource.revision.value && showsPixels(kept.document, state)))
      ) {
        token = kept.token
        undoTokens = kept.undoTokens
        redoTokens = kept.redoTokens
        layerEncodings = kept.layerEncodings
        loadedLayers = kept.loadedLayers
        lastStrip = state
        setDocument(kept.document)
        flipbookFrames = kept.document.sprite.frames.map(frame => frame.id)
        options.replaced(kept.document.sprite)
        pending = false
        setLoading(false)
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
          pending = false
          restoring = false
          setLoading(false)
        }
      }
      if (!stale()) void resolveFlipbook(state, !restored)
    } catch (cause) {
      if (stale()) return
      setError(cause instanceof Error ? cause.message : String(cause))
      pending = false
      setLoading(false)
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
      if (active())
        resource.setRejectedLayers(isNotFound(cause) ? null : { path, reason: 'unreadable' })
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
      sprite ? null : { path, source, reason: mismatch ? 'mismatch' : 'invalid' }
    )
    const current = untrack(document)
    // Painting already started on the flat document (a gesture may be open, which
    // hides it from canUndo); replacing it now would drop that work.
    if (!sprite || !current || current.busy || current.canUndo || current.canRedo) return false
    // Keep the file's resource open so later edits update it.
    resource.setLayerDocument(path)
    const next = new SpriteDocument(sprite)
    layerEncodings = encodings
    loadedLayers = { token, source }
    setDocument(next)
    flipbookFrames = next.sprite.frames.map(frame => frame.id)
    options.replaced(next.sprite)
    return true
  }

  let layerWrite: Promise<void> = Promise.resolve()
  let layerTimer: ReturnType<typeof setTimeout> | undefined
  let pendingLayerWrite: {
    resource: TextureResource
    sprite: Sprite
    path: string
    encodings: LayerEncodings
    /** The text to write when the document is back at its loaded state. */
    source: string | null
  } | null = null
  const layerWriteGen = new WeakMap<TextureResource, number>()
  let releaseLayerSync: (() => void) | null = null
  let flipbookWrite: Promise<void> = Promise.resolve()
  /** Fields of the texture's flipbook entry that were edited here and aren't in the file yet. */
  let unwrittenFields: Partial<FlipbookEntry> = {}

  function bumpLayerGen(resource: TextureResource): number {
    const next = (layerWriteGen.get(resource) ?? 0) + 1
    layerWriteGen.set(resource, next)
    return next
  }

  function cancelPendingLayers(resource: TextureResource) {
    if (pendingLayerWrite?.resource === resource) {
      clearTimeout(layerTimer)
      layerTimer = undefined
      pendingLayerWrite = null
    }
    bumpLayerGen(resource)
  }

  function scheduleLayerFlush() {
    clearTimeout(layerTimer)
    layerTimer = setTimeout(() => {
      layerTimer = undefined
      // Never encode half-painted live pixels while a gesture is still open.
      if (untrack(document)?.busy) {
        if (pendingLayerWrite && !disposed) scheduleLayerFlush()
        return
      }
      void flushPendingLayers()
    }, LAYER_WRITE_DEBOUNCE_MS)
  }

  function flushPendingLayers(): Promise<void> {
    clearTimeout(layerTimer)
    layerTimer = undefined
    const next = pendingLayerWrite
    if (!next) return layerWrite
    pendingLayerWrite = null
    const { resource, sprite, path, encodings, source } = next
    const gen = bumpLayerGen(resource)
    layerWrite = layerWrite
      .then(async () => {
        if (layerWriteGen.get(resource) !== gen) return
        const target = resource.setLayerDocument(layerFilePathFor(path))
        if (!target) return
        await target.flushEdits()
        if (layerWriteGen.get(resource) !== gen) return
        // Undo took the texture back to plain pixels and no layer file was ever
        // saved: drop the draft, or the texture stays unsaved at its saved state.
        if (!spriteNeedsLayerFile(sprite) && target.observedDisk() === null) {
          if (target.hasUnsavedChangesNow?.()) await target.revert()
          return
        }
        const text = source ?? (await encodeLayerFile(sprite, path, encodings))
        if (layerWriteGen.get(resource) !== gen) return
        if (target.snapshot().source !== text) await commitSidecar(target, text)
      })
      .catch(() => {
        // A failed layer write leaves the PNG saved; the next edit tries again.
      })
    return layerWrite
  }

  /**
   * Keep the texture's flipbook entry in step with its frames. An explicit
   * `frames` sequence is remapped by frame identity, so reordering, deleting
   * and adding frames keep the authored order, with new frames appended. A
   * block texture that gains its first extra frame gets an entry, which is
   * what makes it animate in game.
   */
  function syncFlipbook() {
    const current = untrack(document)
    const context = options.context()
    const resource = options.resource()
    if (!current || !context || !resource) return
    const ids = current.sprite.frames.map(frame => frame.id)
    const previous = flipbookFrames ?? ids
    flipbookFrames = ids
    if (previous.length === ids.length && previous.every((id, index) => ids[index] === id)) return
    const resolved = untrack(flipbook)
    if (resolved && !resolved.heuristic) {
      const sequence = resolved.entry.frames
      if (!Array.isArray(sequence)) return
      // Renumber now, so the playback order shown (and edited next) speaks in the new frames.
      const kept = sequence
        .map(slot => previous[slot])
        .filter((id): id is string => !!id && ids.includes(id))
        .map(id => ids.indexOf(id))
      const added = ids.flatMap((id, index) => (previous.includes(id) ? [] : [index]))
      const frames = [...kept, ...added]
      setFlipbook({ ...resolved, entry: { ...resolved.entry, frames } })
      writeEntry(resource, resolved, { frames })
      return
    }
    if (ids.length < 2) return
    const texturePath = options.path()
    const owner = bound
    flipbookWrite = flipbookWrite
      .then(async () => {
        // Another map's entry is in the signal after a texture set switched maps.
        if (bound !== owner) return
        // An earlier queued write may have registered the entry by now.
        const latest = untrack(flipbook)
        if (latest && !latest.heuristic) return
        const jsonPath = latest?.jsonPath ?? flipbookJsonPathFor(texturePath)
        if (!jsonPath) return
        const target = resource.setFlipbookDocument(jsonPath)
        if (!target) return
        await target.flushEdits()
        await appendEntry(target, jsonPath, latest)
      })
      .catch(() => {
        // Flipbook metadata is optional; the strip itself is saved either way.
      })
  }

  /**
   * Queue a write of edited fields of the texture's flipbook entry. Only these are written, as
   * somebody may have changed others in the file. One write takes all that wait by then.
   */
  function writeEntry(
    resource: TextureResource,
    { jsonPath, entryIndex, entry }: ResolvedFlipbook,
    patch: Partial<FlipbookEntry>
  ) {
    if (!options.context()) return
    // Each map of a texture set has its own.
    const unwritten = Object.assign(unwrittenFields, patch)
    flipbookWrite = flipbookWrite
      .then(async () => {
        const fields = { ...unwritten }
        const target = resource.setFlipbookDocument(jsonPath)
        if (!target) return
        await target.flushEdits()
        const isWritten = await target.edit(
          doc => updateFlipbookEntryChanges(doc, entry.flipbook_texture, entryIndex, fields),
          { allowInvalid: true }
        )
        if (isWritten)
          for (const key of Object.keys(fields) as (keyof FlipbookEntry)[])
            if (unwritten[key] === fields[key]) delete unwritten[key]
        cleanIfSaved(target)
      })
      .catch(() => {
        // The entry stays as the file has it; the next edit tries again.
      })
  }

  /** Register the texture in its pack's `flipbook_textures.json`, so it animates in game. */
  async function appendEntry(
    target: NonNullable<ReturnType<TextureResource['setFlipbookDocument']>>,
    jsonPath: string,
    resolved: ResolvedFlipbook | null
  ) {
    const context = options.context()
    const current = untrack(document)
    if (!context || !current) return
    const ids = current.sprite.frames.map(frame => frame.id)
    const pack = jsonPath.slice(0, -'textures/flipbook_textures.json'.length)
    const stem = options
      .path()
      .replace(/\\/g, '/')
      .slice(pack.length)
      .replace(/\.[^./]+$/, '')
    const entry: FlipbookEntry = {
      flipbook_texture: stem,
      atlas_tile: stem.split('/').pop() || 'texture',
      ticks_per_frame: 10
    }
    let entryIndex = -1
    const isAdded = await target.edit(
      doc => {
        const next = appendFlipbookEntryChanges(doc, entry)
        entryIndex = next.entryIndex
        return next.changes
      },
      { allowInvalid: true }
    )
    // Somebody changed the file first, so the texture still has no entry that edits could go to.
    if (!isAdded) return
    cleanIfSaved(target)
    setFlipbook({
      entry,
      jsonPath,
      entryIndex,
      layout: resolved?.layout ?? {
        imageWidth: current.sprite.width,
        imageHeight: current.sprite.height * ids.length,
        replicate: 1,
        frameSize: current.sprite.width,
        slotCount: ids.length,
        playbackSequence: ids.map((_, index) => index),
        requiredSlotCount: ids.length
      },
      heuristic: false,
      warnings: []
    })
  }

  /** Change the texture's flipbook entry: timing, smoothing, atlas tile or playback order. */
  function editFlipbook(patch: Partial<FlipbookEntry>) {
    const resolved = untrack(flipbook)
    const resource = options.resource()
    if (!resolved || resolved.heuristic || !resource) return
    const entry: FlipbookEntry = { ...resolved.entry, ...patch }
    for (const key of Object.keys(entry) as (keyof FlipbookEntry)[])
      if (entry[key] === undefined) delete entry[key]
    setFlipbook({ ...resolved, entry })
    writeEntry(resource, resolved, patch)
  }

  /** Add an entry for a texture whose strip only looks like a flipbook. */
  function registerFlipbook() {
    const resolved = untrack(flipbook)
    const resource = options.resource()
    const jsonPath = resolved?.jsonPath ?? flipbookJsonPathFor(options.path())
    if (!resource || !jsonPath || (resolved && !resolved.heuristic)) return
    flipbookWrite = flipbookWrite
      .then(async () => {
        const target = resource.setFlipbookDocument(jsonPath)
        if (!target) return
        await target.flushEdits()
        await appendEntry(target, jsonPath, resolved)
      })
      .catch(() => {})
  }

  /**
   * Keep the layer file in step with the document: written once the sprite
   * holds something a PNG cannot (layers, layer settings, tags), and kept up
   * to date from then on. Rapid strokes coalesce via a short debounce and flush
   * eagerly on save, flush, map switch, or dispose. It saves and reverts with
   * the texture.
   */
  function writeLayers() {
    const resource = options.resource()
    const current = untrack(document)
    if (!resource || !current || isOpenedFilePath(options.path())) return
    const sprite = current.sprite
    const open = resource.layerDocument.value
    if (resource.rejectedLayers() || (!open && !spriteNeedsLayerFile(sprite))) {
      cancelPendingLayers(resource)
      return
    }
    pendingLayerWrite = {
      resource,
      sprite,
      path: options.path(),
      encodings: layerEncodings,
      source: loadedLayers?.token === token ? loadedLayers.source : null
    }
    scheduleLayerFlush()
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
      setFlipbook(result.active)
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

  function recordStep(
    resource: TextureResource,
    current: SpriteDocument,
    revision = nextToken(token)
  ) {
    undoTokens.push(token)
    if (undoTokens.length > current.undoDepth) {
      undoTokens.splice(0, undoTokens.length - current.undoDepth)
      resource.discardUndoBefore(undoTokens[0] ?? token)
    }
    redoTokens = []
    token = revision
  }

  /** Write the document's pixels to the resource as one undoable commit. */
  function commit(change?: SpriteChange) {
    const current = untrack(document)
    const resource = options.resource()
    const state = resource?.value.value
    if (!current || !resource || !state) return
    const previous = lastStrip
    const regions =
      change && !change.structure && previous && (previous.contentRevision ?? 0) === token
        ? spriteStripRegions(current.sprite, change)
        : null
    recordStep(resource, current)
    if (previous && regions) {
      lastStrip = new StudioDelta(previous, regions, token)
    } else {
      const strip = spriteToStrip(current.sprite)
      lastStrip = new StudioSnapshot(makeImageData(strip.width, strip.height, strip.rgba), token)
    }
    publishing = true
    const published = resource.commit(lastStrip)
    writeLayers()
    syncFlipbook()
    schedulePreview(published)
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
    if (!current || !resource || pending) return false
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
    const mine = nextToken(token)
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
      recordStep(resource, current, mine)
      options.changed(change)
      setDocument(current)
      lastStrip = resource.value.value
      writeLayers()
      schedulePreview()
      return true
    } finally {
      if (current.busy) gesture.cancel()
      resizing = 0
      setBusy(false)
    }
  }

  function schedulePreview(published?: Promise<boolean>) {
    clearTimeout(previewTimer)
    previewJob?.abort()
    const resource = bound
    const revision = token
    const publication = published?.catch(() => false)
    const timer = setTimeout(async () => {
      // A slow encoder must not trigger a second synchronous PNG for the tab.
      const ready = await publication
      if (!resource || disposed || timer !== previewTimer || bound !== resource) return
      const { value, bytes } = resource.snapshot()
      if (!value) return
      const path = options.path()
      const job = new AbortController()
      previewJob = job
      const png =
        ready && bytes && value.contentRevision === revision && extensionOf(path) === 'png'
          ? bytes
          : await encodeTextureFile('preview.png', value, job.signal).catch(() => null)
      if (!png || job.signal.aborted) return
      const url = await imageBytesToPreviewUrl('preview.png', png)
      if (disposed || timer !== previewTimer || bound !== resource) return URL.revokeObjectURL(url)
      if (previewUrl) URL.revokeObjectURL(previewUrl)
      previewUrl = url
      options.previewUpdated(url)
    }, 250)
    previewTimer = timer
  }

  // Bind to the resource, and rebind when a texture set switches maps.
  createEffect(options.resource, next =>
    untrack(() => {
      if (next === bound || disposed) return
      if (bound) options.settle()
      const outgoingRelease = releaseLayerSync
      releaseLayerSync = null
      const flushed = flushPendingLayers()
      if (outgoingRelease) void flushed.finally(outgoingRelease)
      retain(bound)
      bound = next
      lastStrip = null
      if (next?.registerLayerSync) {
        releaseLayerSync = next.registerLayerSync({
          flush: () => flushPendingLayers(),
          cancel: () => cancelPendingLayers(next)
        })
      }
      setFlipbook(null)
      unwrittenFields = {}
      flipbookFrames = null
      void load()
    })
  )

  /**
   * Step the document back or forward until its token is `revision`. Returns
   * false when the token is not on that side or the document ran out of steps
   * first; the caller then rebuilds the document from the resource's pixels.
   */
  function stepTo(current: SpriteDocument, revision: number, direction: 'undo' | 'redo') {
    const from = direction === 'undo' ? undoTokens : redoTokens
    const to = direction === 'undo' ? redoTokens : undoTokens
    const index = from.lastIndexOf(revision)
    if (index < 0) return false
    while (from.length > index) {
      const change = direction === 'undo' ? current.undo() : current.redo()
      if (!change) return false
      to.push(token)
      token = from.pop()!
      options.changed(change)
    }
    return true
  }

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
        if (!state || !current || disposed || pending || resource !== bound) return
        const revision = state.contentRevision ?? 0
        if (resizing && revision === resizing) return
        if (
          revision === token &&
          (revision !== 0 || lastStrip?.imageData.data === state.imageData.data)
        ) {
          publishing = false
          // Keep the exact resource identity for the next history transition.
          lastStrip = state
          return
        }
        // Queued edits can publish intermediate revisions whose sprite steps
        // were already evicted. They are echoes, not history requests.
        if (publishing && revision > 0 && revision < token) return
        // A drag or color filter preview belongs to the document as it was.
        options.settle()
        // One resource step can span several document steps: past its limit
        // the texture history folds the oldest steps after the save into one.
        if (
          // Only undo leaves redo history at revision zero. A revert or reload
          // can replace layers even when the flattened pixels look identical.
          (revision !== 0 || resource?.history.canRedo) &&
          (stepTo(current, revision, 'undo') || stepTo(current, revision, 'redo')) &&
          (revision !== 0 || showsPixels(current, state))
        ) {
          lastStrip = state
          setDocument(current)
          writeLayers()
          syncFlipbook()
          schedulePreview()
          return
        }
        adopt(state, flipbook())
        schedulePreview()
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
    flipbook,
    error,
    loading,
    commit,
    editFlipbook,
    registerFlipbook,
    resizeAlongside,
    /** A texture-set resize is being written; strokes, edits and history wait for it. */
    resizing: () => resizing !== 0,
    /** The layer file is still being matched; strokes and edits wait for it. */
    restoring: () => restoring,
    busy,
    undo: () => options.resource()?.undo(),
    redo: () => options.resource()?.redo(),
    flush: async () => {
      await flushPendingLayers()
      await flipbookWrite
      await options.resource()?.flush()
    },
    dispose() {
      retain(bound)
      disposed = true
      lastStrip = null
      clearTimeout(previewTimer)
      previewJob?.abort()
      const outgoingRelease = releaseLayerSync
      releaseLayerSync = null
      const flushed = flushPendingLayers()
      if (outgoingRelease) void flushed.finally(outgoingRelease)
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
const LAYER_WRITE_DEBOUNCE_MS = 300

type Sidecar = {
  commit(source: string, options: { allowInvalid: boolean }): Promise<boolean>
  snapshot(): { source: string; recovered: boolean }
  observedDisk(): string | null
  markClean(): void
}

/** Write a side file (layers, flipbook JSON). */
export async function commitSidecar(target: Sidecar, text: string): Promise<void> {
  await target.commit(text, { allowInvalid: true })
  cleanIfSaved(target)
}

/**
 * The history of a side file only counts steps, so undoing a gesture rewrites the earlier text as a
 * new edit and the file would stay unsaved. Text that matches what is on disk is clean again, unless
 * the file was restored from a recovered draft.
 */
function cleanIfSaved(target: Sidecar) {
  const { source, recovered } = target.snapshot()
  if (!recovered && source === target.observedDisk()) target.markClean()
}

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

/** Revision tokens only need to differ from every earlier one in this session. */
function nextToken(previous: number): number {
  return Math.max(previous + 1, Date.now())
}

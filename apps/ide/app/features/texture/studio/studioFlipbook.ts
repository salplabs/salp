import { SerialQueue } from '@salplabs/task-queue'
import { flipbookJsonPathFor, type FlipbookEntry } from '@salplabs/editor-texture/flipbook-file'
import { appendFlipbookEntryChanges, updateFlipbookEntryChanges } from '../flipbookDocument'
import { Cell } from '~/shared/cell'
import { untrack } from '@solidjs/signals'
import type { ResolvedFlipbook } from '@salplabs/editor-texture'
import type { Sprite, SpriteDocument } from '@salplabs/editor-texture/sprite'
import type { ImageEditContext } from '~/workbench/preview/previewContext'
import type { TextureResource } from '../textureEditorResource'
import { cleanIfSaved } from './studioLayerWriter'

export function createStudioFlipbook(
  options: {
    path(): string
    context(): ImageEditContext | null
    resource(): TextureResource | undefined
  },
  document: () => SpriteDocument | null
) {
  const flipbook = new Cell<ResolvedFlipbook | null>(null)
  /** Frame ids in strip order when `flipbook_textures.json` last matched them. */
  let flipbookFrames: readonly string[] | null = null
  const writes = new SerialQueue({ defer: true })
  /** Fields of the texture's flipbook entry that were edited here and aren't in the file yet. */
  let unwrittenFields: Partial<FlipbookEntry> = {}
  let revision = 0

  function pendingFields(resource: TextureResource) {
    const current = resource.flipbookRevision()
    if (revision !== current) {
      revision = current
      unwrittenFields = {}
    }
    return unwrittenFields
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
    const slots = current.sprite.frames
    if (
      flipbookFrames?.length === slots.length &&
      flipbookFrames.every((id, index) => slots[index]!.id === id)
    )
      return
    const ids = slots.map(frame => frame.id)
    const previous = flipbookFrames
    flipbookFrames = ids
    if (!previous) return
    const resolved = flipbook.now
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
      flipbook.set({ ...resolved, entry: { ...resolved.entry, frames } })
      writeEntry(resource, resolved, { frames })
      return
    }
    if (ids.length < 2) return
    queueRegistration(resource, current)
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
    const unwritten = Object.assign(pendingFields(resource), patch)
    const started = revision
    const isCurrent = () => resource.flipbookRevision() === started
    void writes.enqueue(async () => {
      try {
        const fields = { ...unwritten }
        if (!isCurrent() || !Object.keys(fields).length) return
        const target = resource.setFlipbookDocument(jsonPath)
        if (!target) return
        await target.flushEdits()
        const isWritten = await target.edit(
          doc => updateFlipbookEntryChanges(doc, entry.flipbook_texture, entryIndex, fields),
          { allowInvalid: true, isCurrent }
        )
        if (isWritten)
          for (const key of Object.keys(fields) as (keyof FlipbookEntry)[])
            if (unwritten[key] === fields[key]) delete unwritten[key]
        cleanIfSaved(target)
      } catch {
        // The entry stays as the file has it; the next edit tries again.
      }
    })
  }

  /** Register the texture in its pack's `flipbook_textures.json`, so it animates in game. */
  async function appendEntry(
    resource: TextureResource,
    current: SpriteDocument,
    jsonPath: string,
    resolved: ResolvedFlipbook | null,
    bind: Partial<FlipbookEntry>,
    isCurrent: () => boolean
  ) {
    const target = resource.setFlipbookDocument(jsonPath)
    if (!target) return
    await target.flushEdits()
    if (!options.context()) return
    const count = current.sprite.frames.length
    const pack = jsonPath.slice(0, -'textures/flipbook_textures.json'.length)
    const stem = (resource.sourcePaths?.[0] ?? options.path())
      .replace(/\\/g, '/')
      .slice(pack.length)
      .replace(/\.[^./]+$/, '')
    let entry: FlipbookEntry = {
      flipbook_texture: stem,
      atlas_tile: stem.split('/').pop() || 'texture',
      ticks_per_frame: 10
    }
    let entryIndex = -1
    const isAdded = await target.edit(
      doc => {
        const next = appendFlipbookEntryChanges(doc, entry)
        ;({ entryIndex, entry } = next)
        return next.changes
      },
      { allowInvalid: true, isCurrent }
    )
    // Somebody changed the file first, so the texture still has no entry that edits could go to.
    if (!isAdded || !isCurrent()) return
    cleanIfSaved(target)
    if (bind !== unwrittenFields) return
    flipbook.set({
      entry,
      jsonPath,
      entryIndex,
      layout: resolved?.layout ?? {
        imageWidth: current.sprite.width,
        imageHeight: current.sprite.height * count,
        replicate: 1,
        frameSize: current.sprite.width,
        slotCount: count,
        playbackSequence: Array.from({ length: count }, (_, index) => index),
        requiredSlotCount: count
      },
      heuristic: false,
      warnings: []
    })
  }

  /** Change the texture's flipbook entry: timing, smoothing, atlas tile or playback order. */
  function editFlipbook(patch: Partial<FlipbookEntry>) {
    const resolved = flipbook.now
    const resource = options.resource()
    if (!resolved || resolved.heuristic || !resource) return
    const entry: FlipbookEntry = { ...resolved.entry, ...patch }
    for (const key of Object.keys(entry) as (keyof FlipbookEntry)[])
      if (entry[key] === undefined) delete entry[key]
    flipbook.set({ ...resolved, entry })
    writeEntry(resource, resolved, patch)
  }

  /** Add an entry for a texture whose strip only looks like a flipbook. */
  function registerFlipbook() {
    const resource = options.resource()
    const current = untrack(document)
    if (resource && current) queueRegistration(resource, current)
  }

  function queueRegistration(resource: TextureResource, current: SpriteDocument) {
    const bind = pendingFields(resource)
    const started = revision
    const isCurrent = () => resource.flipbookRevision() === started
    const resolved = flipbook.now
    if (resolved && !resolved.heuristic) return
    void writes.enqueue(async () => {
      try {
        // A previous queued registration can finish before this one starts.
        const latest = bind === unwrittenFields ? flipbook.now : resolved
        if (latest && !latest.heuristic) return
        const jsonPath =
          latest?.jsonPath ?? flipbookJsonPathFor(resource.sourcePaths?.[0] ?? options.path())
        if (!jsonPath || !isCurrent()) return
        await appendEntry(resource, current, jsonPath, latest, bind, isCurrent)
      } catch {
        // Flipbook metadata is optional. The strip is saved either way.
      }
    })
  }

  return {
    read: () => flipbook.value,
    resolve: (value: ResolvedFlipbook | null) => flipbook.set(value),
    edit: editFlipbook,
    register: registerFlipbook,
    sync: syncFlipbook,
    hasPendingEdits: () => !!writes.pending,
    flush: () => writes.flush(),
    install(sprite: Sprite) {
      flipbookFrames = sprite.frames.map(frame => frame.id)
    },
    reset() {
      flipbook.set(null)
      unwrittenFields = {}
      flipbookFrames = null
    }
  }
}

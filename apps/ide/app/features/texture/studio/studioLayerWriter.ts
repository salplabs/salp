import {
  encodeLayerFile,
  spriteNeedsLayerFile,
  type LayerEncodings,
  type Sprite,
  type SpriteDocument
} from '@salplabs/editor-texture/sprite'
import { layerFilePathFor } from '~/workbench/editor/studioFiles'
import { isOpenedFilePath } from '~/files/openedFiles'
import type { TextureResource } from '../textureEditorResource'

export type LayerSource = {
  encodings: LayerEncodings
  /** Undo to this revision restores the original file, including its format version. */
  original?: { token: number; source: string }
}

export function createLayerWriter(busy: () => boolean) {
  let layerWrite: Promise<void> = Promise.resolve()
  let layerTimer: ReturnType<typeof setTimeout> | undefined
  type Write = {
    resource: TextureResource
    sprite: Sprite
    path: string
    encodings: LayerEncodings
    /** The text to write when the document is back at its loaded state. */
    source: string | null
  }
  let pendingLayerWrite: Write | null = null
  const writing = new WeakMap<TextureResource, Write>()
  let releaseLayerSync: (() => void) | null = null

  function cancelPendingLayers(resource: TextureResource) {
    if (pendingLayerWrite?.resource === resource) {
      clearTimeout(layerTimer)
      layerTimer = undefined
      pendingLayerWrite = null
    }
    writing.delete(resource)
  }

  function scheduleLayerFlush() {
    clearTimeout(layerTimer)
    layerTimer = setTimeout(() => {
      layerTimer = undefined
      // Never encode half-painted live pixels while a gesture is still open.
      if (busy()) {
        if (pendingLayerWrite) scheduleLayerFlush()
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
    writing.set(resource, next)
    layerWrite = layerWrite
      .then(async () => {
        if (writing.get(resource) !== next) return
        const target = resource.setLayerDocument(layerFilePathFor(path))
        if (!target) return
        await target.flushEdits()
        if (writing.get(resource) !== next) return
        // Undo took the texture back to plain pixels and no layer file was ever
        // saved: drop the draft, or the texture stays unsaved at its saved state.
        if (!spriteNeedsLayerFile(sprite) && target.observedDisk() === null) {
          if (target.hasUnsavedChangesNow?.()) await target.revert()
          return
        }
        const text = source ?? (await encodeLayerFile(sprite, path, encodings))
        if (writing.get(resource) !== next) return
        if (target.snapshot().source !== text) await commitSidecar(target, text)
      })
      .catch(() => {
        // A failed layer write leaves the PNG saved; the next edit tries again.
      })
      .finally(() => {
        if (writing.get(resource) === next) writing.delete(resource)
      })
    return layerWrite
  }

  /** Coalesce strokes until save, map switch, disposal or a pause. */
  function write(
    resource: TextureResource | undefined,
    current: SpriteDocument | null,
    path: string,
    { encodings, original }: LayerSource
  ) {
    if (!resource || !current || isOpenedFilePath(path)) return
    const sprite = current.sprite
    const open = resource.layerDocument.value
    if (resource.rejectedLayers() || (!open && !spriteNeedsLayerFile(sprite))) {
      cancelPendingLayers(resource)
      return
    }
    pendingLayerWrite = {
      resource,
      sprite,
      path,
      encodings,
      source: original?.token === current.contentRevision ? original.source : null
    }
    scheduleLayerFlush()
  }

  return {
    write,
    hasPendingEdits: (resource: TextureResource | undefined) =>
      !!pendingLayerWrite || (!!resource && writing.has(resource)),
    flush: flushPendingLayers,
    cancel: cancelPendingLayers,
    bind(next: TextureResource | undefined) {
      if (next?.registerLayerSync) {
        releaseLayerSync = next.registerLayerSync({
          flush: flushPendingLayers,
          cancel: () => cancelPendingLayers(next)
        })
      }
    },
    release() {
      const outgoingRelease = releaseLayerSync
      releaseLayerSync = null
      const flushed = flushPendingLayers()
      if (outgoingRelease) void flushed.finally(outgoingRelease)
    }
  }
}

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
export function cleanIfSaved(target: Sidecar) {
  const { source, recovered } = target.snapshot()
  if (!recovered && source === target.observedDisk()) target.markClean()
}

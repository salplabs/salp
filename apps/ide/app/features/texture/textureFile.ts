import type { ReadonlyPort } from '~/workbench/resources/ports'
import { encodeTextureFile } from './textureEncode'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import { createProjectBinaryResource } from '~/workbench/resources/binaryResource'
import { discardChanges } from '@salplabs/ide-core/workspace'
import { createPixelPatchHistory } from './pixelHistory'
import { layerFilePathFor } from '~/workbench/editor/studioFiles'
import { decodeImageBytes } from '~/shared/image/imageCodec'
import { createSignal, runWithOwner } from '@solidjs/signals'
import { StudioDelta } from './model/texturePixels'
import type { OpenFile } from '~/workbench/resources/openFiles'
import type { BinaryResource, DocumentResource } from '~/workbench/resources/editorResources'
import type {
  EditorResourceHandle,
  EditorResourceRegistry
} from '~/workbench/resources/editorResourceStore'
import { resourcePort } from '~/workbench/resources/resourcePort'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { receiveTexture, sameTextureContent } from './textureResourceValues'
import type { TextureResourceState } from './textureEditorResource'

type TextureLayerSync = {
  flush(): Promise<void>
  cancel(): void
}

/** The layer file doesn't fit the texture. */
type RejectedLayers = {
  reason: 'mismatch' | 'invalid' | 'unreadable'
  source?: string
  moving?: boolean
  failed?: boolean
}

type TextureResource = BinaryResource<TextureResourceState> & {
  readonly flipbookDocument: Readonly<ReadonlyPort<DocumentResource | null>>
  /** Load the canonical bytes once and share that promise with the pane. */
  ensureLoaded(): Promise<boolean>
  /** Queued edits of this texture expire when its flipbook is discarded. */
  flipbookRevision(): number
  setFlipbookDocument(path: string | null): DocumentResource | null
  /** The studio's layer source file, saved and reverted with the texture. */
  readonly layerDocument: Readonly<ReadonlyPort<DocumentResource | null>>
  discardUndoBefore(revision: number): void
  setLayerDocument(path: string | null): DocumentResource | null
  rejectedLayers(): RejectedLayers | null
  setRejectedLayers(issue: RejectedLayers | null): void
  trashRejectedLayers(issue: RejectedLayers): Promise<void>
  /** Register a deferred layer-file writer so save, flush and revert stay in sync. */
  registerLayerSync?(sync: TextureLayerSync): () => void
}

export function createTextureFile(
  store: EditorResourceRegistry,
  identity: string,
  file: OpenFile
): TextureResource {
  const { services } = store
  let flipbookRevision = 0
  const flipbook = createSidecarOwner(store)
  const flipbookDocument = flipbook.document
  // Layer files hold megabytes of pixels that only the studio reads, from their text.
  const layers = createSidecarOwner(store)
  const [rejectedLayers, setRejectedLayers] = createSignal<RejectedLayers | null>(null)
  let movingLayers = false
  const sidecars = [flipbook, layers]
  const layerSyncs = new Set<TextureLayerSync>()
  const flushLayerSyncs = async () => {
    await Promise.all([...layerSyncs].map(sync => sync.flush()))
  }
  const encoding = new AbortController()
  const history = createPixelPatchHistory()
  const baseResource: BinaryResource<TextureResourceState> =
    createProjectBinaryResource<TextureResourceState>({
      identity,
      file,
      clone: receiveTexture,
      overlayDelay: value => (value instanceof StudioDelta ? 100 : 0),
      equals: sameTextureContent,
      history,
      additionalChanges: {
        read: () => sidecars.some(owner => Boolean(owner.read()?.dirty.value)),
        snapshot: () => sidecars.some(owner => Boolean(owner.snapshot()?.hasUnsavedChangesNow?.()))
      },
      decode: async bytes => ({
        imageData: await decodeImageBytes(file.path, bytes)
      }),
      encode: async state => {
        return encodeTextureFile(file.path, state, encoding.signal)
      },
      services,
      afterSave: async () => {
        await flushLayerSyncs()
        for (const owner of sidecars) {
          const document = owner.snapshot()
          if (document?.hasUnsavedChangesNow?.()) await document.save()
        }
      },
      beforeRevert: async kept => {
        const metadata = flipbook.snapshot()
        if (!metadata || !kept?.has(metadata)) flipbookRevision++
        for (const sync of layerSyncs) sync.cancel()
        let reverted = true
        for (const owner of sidecars) {
          const document = owner.snapshot()
          if (!document?.hasUnsavedChangesNow?.() || kept?.has(document)) continue
          if (!(await (kept ? discardChanges(document) : document.revert()))) reverted = false
        }
        // A kept sidecar draft keeps the texture dirty; fail the discard visibly.
        if (!reverted) {
          throw new Error(`Could not discard flipbook changes for ${file.path}.`)
        }
      }
    })
  let initialLoad: Promise<boolean> | null = null
  const ensureLoaded = () => {
    if (baseResource.snapshot().value !== null) return Promise.resolve(true)
    initialLoad ??= services
      .readBytes(file.path)
      .then(bytes => (baseResource.snapshot().value === null ? baseResource.load(bytes) : true))
      .catch(cause => {
        if (baseResource.snapshot().value !== null) return true
        baseResource.setError(cause instanceof Error ? cause.message : String(cause))
        return false
      })
      .finally(() => {
        initialLoad = null
      })
    return initialLoad
  }
  const dispose = baseResource.dispose
  const flush = baseResource.flush
  const close = baseResource.close
  return Object.assign(baseResource, {
    members: () => sidecars.flatMap(owner => owner.snapshot() ?? []),
    flipbookDocument,
    flipbookRevision: () => flipbookRevision,
    ensureLoaded,
    flush: async () => {
      await initialLoad
      await flushLayerSyncs()
      await flush()
    },
    setFlipbookDocument: flipbook.set,
    layerDocument: layers.document,
    setLayerDocument: layers.set,
    discardUndoBefore: (revision: number) => history.discardBefore(revision),
    rejectedLayers: heldWhileHidden(rejectedLayers),
    setRejectedLayers,
    async trashRejectedLayers(issue: RejectedLayers) {
      const path = layerFilePathFor(file.path)
      if (movingLayers || rejectedLayers() !== issue) return
      movingLayers = true
      const moving = { ...issue, moving: true }
      setRejectedLayers(moving)
      try {
        // A failed read could mean this path is a directory. Only move a
        // readable file, and compare its contents when we have the original.
        const source = await services.readExternalText(path)
        if (
          layerFilePathFor(file.path) !== path ||
          (issue.source !== undefined && source !== issue.source)
        )
          throw new Error('Could not verify the saved layers.')
        await services.deleteFile(path)
        layers.set(null)
        setRejectedLayers(previous => (previous === moving ? null : previous))
      } catch {
        setRejectedLayers(previous => (previous === moving ? { ...issue, failed: true } : previous))
      } finally {
        movingLayers = false
      }
    },
    registerLayerSync: (sync: TextureLayerSync) => {
      layerSyncs.add(sync)
      return () => {
        layerSyncs.delete(sync)
      }
    },
    close: async () => {
      try {
        await flushLayerSyncs()
        await close?.()
      } finally {
        encoding.abort()
        layerSyncs.clear()
        flipbook.dispose()
        layers.dispose()
      }
    },
    dispose: () => {
      encoding.abort()
      layerSyncs.clear()
      flipbook.dispose()
      layers.dispose()
      dispose()
    }
  })
}

function createSidecarOwner(store: EditorResourceRegistry) {
  let handle: EditorResourceHandle<DocumentResource> | undefined
  const snapshot = () => handle?.resource ?? null
  const [read, setDocument] = createSignal<DocumentResource | null>(null)
  function dispose() {
    handle?.release()
    handle = undefined
    runWithOwner(null, () => setDocument(null))
  }
  const set = (jsonPath: string | null) => {
    if (sameDocumentPath(handle?.resource.path, jsonPath)) return snapshot()
    dispose()
    if (!jsonPath) return null
    handle = store.acquireDocument(jsonPath)
    const document = handle.resource
    runWithOwner(null, () => setDocument(document))
    return document
  }
  return { document: resourcePort(read), read, snapshot, set, dispose }
}

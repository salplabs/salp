import { encodeTextureFile } from './textureEncode'
import { StudioDelta } from './model/texturePixels'
import { escapePointerSegment } from '@salplabs/json-source'
import { changesFor, SharedTape } from '@salplabs/json-source/tape'
import {
  createMemo,
  createSignal,
  createEffect,
  getOwner,
  onCleanup,
  runWithOwner,
  until,
  untrack
} from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import type { ReadonlyPort } from '~/runtime/ports'
import { createProjectBinaryResource } from '~/workbench/resources/binaryResource'
import type { BinaryResource, DocumentResource } from '~/workbench/resources/editorResources'
import type {
  EditorResourceHandle,
  EditorResourceRegistry
} from '~/workbench/resources/editorResourceStore'
import {
  discardChanges,
  type resourceHistory,
  type TransactionResource
} from '@salplabs/ide-core/workspace'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import { missingFileError } from '~/workbench/resources/resourceAccess'
import { resourcePort } from '~/workbench/resources/resourcePort'
import { createPixelPatchHistory } from './pixelHistory'
import {
  type PixelRect,
  expandHexDigits,
  type FlipbookViewMode,
  type ResolvedFlipbook,
  resizeCanvasImageData,
  type ResizeCanvasAnchor
} from '@salplabs/editor-texture'
import { layerFilePathFor } from '~/utils/studioFiles'

import { decodeImageBytes } from '~/shared/image/imageCodec'
import { normalizeDocumentPath, sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { resolvePreviewTexturePath, type PreviewAssetStore } from '~/shared/preview/assetStore'
import { receiveTexture, sameTextureContent, textureSetMapPadding } from './textureResourceValues'

/** Shared flipbook session state for a texture-set's primary color source. */
export type TextureSetAnimationState = {
  sourcePath: string
  resolved: ResolvedFlipbook | null
  activeSlot: number
  viewMode: FlipbookViewMode
  previewPlaying: boolean
}

export type TextureResourceState = {
  imageData: ImageData
  /** Monotonic editor-side revision for persisted pixel content. */
  contentRevision?: number
}

export {
  cloneTextureResourceState,
  sameTextureContent,
  sameImageDataContent,
  samePixelBytes,
  textureSetMapPadding
} from './textureResourceValues'

type TextureCommitOptions = {
  addHistory?: boolean
  /** Known dirty rect from the studio to skip full-image diffing in history. */
  dirty?: { fromRevision: number; rect: PixelRect | null }
}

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

export type TextureResource = Omit<BinaryResource<TextureResourceState>, 'commit'> & {
  commit(value: TextureResourceState, options?: TextureCommitOptions): Promise<boolean>
  readonly flipbookDocument: Readonly<ReadonlyPort<DocumentResource | null>>
  /** Load the canonical bytes once and share that promise with the pane. */
  ensureLoaded(): Promise<boolean>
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

export type TextureSetLayer = {
  value: unknown
  kind: 'reference' | 'uniform'
}

export type TextureSetDocument = {
  formatVersion: string | null
  layers: Record<string, TextureSetLayer>
  diagnostics: Array<{
    code: string
    instancePath: string
    message: string
    help: string
  }>
}

export type TextureSetResource = Omit<
  TextureResource,
  // Each map is its own texture resource with its own layer file (`activeTexture`).
  | 'layerDocument'
  | 'setLayerDocument'
  | 'discardUndoBefore'
  | 'rejectedLayers'
  | 'setRejectedLayers'
  | 'trashRejectedLayers'
  | keyof TransactionResource
  | 'setTransactionOwner'
  | 'createTransaction'
  | 'stageValue'
  | 'canStageValue'
  | 'kind'
  | 'history'
  | 'error'
  | 'conflict'
> & {
  readonly kind: 'collection'
  readonly error: Readonly<ReadonlyPort<string | null>>
  readonly conflict: Readonly<ReadonlyPort<boolean>>
  readonly isTextureSet: true
  readonly textureSetDocument: Readonly<ReadonlyPort<TextureSetDocument | null>>
  readonly sourceError: Readonly<ReadonlyPort<string | null>>
  readonly activeLayer: Readonly<ReadonlyPort<string | null>>
  /** The active map's own texture resource; the studio paints it directly. */
  readonly activeTexture: Readonly<ReadonlyPort<TextureResource | null>>
  readonly mapRevision: Readonly<ReadonlyPort<number>>
  readonly layerNames: ReadonlyPort<string[]>
  readonly sourceDocument: Readonly<ReadonlyPort<DocumentResource | null>>
  readonly history: ReturnType<typeof resourceHistory>
  readonly selectLayer: (name: string) => Promise<boolean>
  readonly updateTextureSetLayer: (name: string, value: unknown) => Promise<boolean>
  readonly errorForLayer: (name: string) => string | null
  readonly materialForLayer: (name: string) => ImageData | StudioDelta | null
  readonly imageDataForLayer: (name: string) => ImageData | null
  /**
   * Resize every map together. `replace` supplies one map's resized pixels and
   * revision, for an editor that resized its own layered document.
   */
  readonly resizeAllLayers: (
    width: number,
    height: number,
    anchor?: ResizeCanvasAnchor,
    replace?: ResizedMap
  ) => Promise<boolean>
}

export type ResizedMap = {
  readonly resource: TextureResource
  readonly imageData: ImageData
  readonly contentRevision: number
}

/** Compare JSON-compatible texture-set values without considering formatting. */
export function sameTextureSetValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left === 'string' && typeof right === 'string') {
    const normalize = (value: string): string => {
      const trimmed = value.trim()
      const match = trimmed.match(/^#([0-9a-f]{3,8})$/i)
      if (!match) return trimmed
      return `#${expandHexDigits(match[1]!).toLowerCase()}`
    }
    return normalize(left) === normalize(right)
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => sameTextureSetValue(value, right[index]))
  }
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>
    const rightRecord = right as Record<string, unknown>
    const leftKeys = Object.keys(leftRecord)
    const rightKeys = Object.keys(rightRecord)
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        key =>
          Object.prototype.hasOwnProperty.call(rightRecord, key) &&
          sameTextureSetValue(leftRecord[key], rightRecord[key])
      )
    )
  }
  return false
}

/** Resolve a texture-set reference with the shared preview asset resolver. */
export async function resolveTextureSetReferencePath(
  reference: string,
  textureSetPath: string,
  assetStore?: PreviewAssetStore,
  readBytes?: (path: string) => Promise<Uint8Array>
): Promise<string | null> {
  const normalizedPath = normalizeDocumentPath(textureSetPath)
  const slash = normalizedPath.lastIndexOf('/')
  const directory = slash >= 0 ? normalizedPath.slice(0, slash) : ''
  const preferredPath = !reference.includes('/') && directory ? `${directory}/${reference}` : null
  if (assetStore) {
    const resolved = await assetStore.resolveAssetReference(
      reference,
      textureSetPath,
      preferredPath
    )
    if (!resolved) return null
    resolved.release()
    return resolved.resolvedPath
  }
  if (!readBytes) return null
  return resolvePreviewTexturePath({ readBytes }, reference, textureSetPath, preferredPath)
}

/**
 * Project-backed texture-set projection. The active linked map is exposed as
 * the same binary texture state used by the ordinary image editor; other
 * linked maps stay cached so switching channels does not discard edits.
 */
export function acquireTextureSetResource(
  path: string,
  store: EditorResourceRegistry,
  primaryTexturePath?: string
): EditorResourceHandle<TextureSetResource> {
  const handle = store.acquireAt('texture-set', path, (identity, file) => {
    const { services } = store
    // `maps` parses the text, so the document doesn't have to.
    const sourceHandle = store.acquireDocument(path)

    const draft = {
      textureSetDocument: null as TextureSetDocument | null,
      textureSetParseError: null as string | null,
      activeLayer: primaryTexturePath ? 'color' : (null as string | null),
      maps: new Map<string, TextureResource>(),
      mapRevision: 0
    }
    const [read, setPublication] = createSignal({ ...draft })
    const publish = () => runWithOwner(null, () => setPublication({ ...draft }))
    // Handles retain renamed/removed maps until the collection closes, so its
    // canonical history and unsaved background edits stay reachable.
    const textures: EditorResourceHandle<TextureResource>[] = []
    let disposed = false
    let initialized: Promise<boolean> | null = null
    const owner = getOwner()
    const mapWaiter = new AbortController()
    onCleanup(() => mapWaiter.abort())
    const texture = (mapPath: string) => {
      if (disposed) throw new Error('The texture set has closed.')
      let handle = textures.find(({ resource }) =>
        sameDocumentPath(resource.sourcePaths?.[0], mapPath)
      )
      if (!handle) {
        handle = acquireTextureResource(mapPath, store)
        textures.push(handle)
        void (draft.mapRevision++, publish(), draft.mapRevision)
      }
      return handle.resource
    }
    const primary = primaryTexturePath ? texture(primaryTexturePath) : null
    const activeResource = () =>
      draft.activeLayer
        ? (draft.maps.get(draft.activeLayer) ??
          (draft.activeLayer === 'color' || draft.activeLayer === 'color_unlit' ? primary : null))
        : null
    const readActiveResource = createMemo(() => {
      read()
      return activeResource()
    })
    const flipbook = createFlipbookOwner(store)
    const flipbookDocument = flipbook.document
    const members = () => {
      return [
        sourceHandle.resource,
        ...textures.map(handle => handle.resource),
        ...(flipbook.snapshot() ? [flipbook.snapshot()!] : [])
      ]
    }
    const collection = createResourceCollection<TextureResourceState>(
      identity,
      members,
      () => {
        disposed = true
        mapWaiter.abort()
        stopDocumentWatch()
        flipbook.dispose()
        sourceHandle.release()
        for (const handle of textures.splice(0)) handle.release()
      },
      () => {
        read()
        flipbook.read()
        return members()
      }
    )

    const textureSetFields = new Set([
      'color',
      'color_unlit',
      'normal',
      'heightmap',
      'metalness',
      'emissive',
      'roughness',
      'metalness_emissive_roughness',
      'metalness_emissive_roughness_subsurface'
    ])

    const normalizeParsedDocument = (parsed: unknown): TextureSetDocument | null => {
      if (!parsed || typeof parsed !== 'object') return null
      const value = parsed as Record<string, unknown>
      if (value.layers && typeof value.layers === 'object' && !Array.isArray(value.layers)) {
        return parsed as TextureSetDocument
      }
      const root = value['minecraft:texture_set']
      if (!root || typeof root !== 'object' || Array.isArray(root)) return null
      const layers = Object.fromEntries(
        Object.entries(root as Record<string, unknown>)
          .filter(([name]) => textureSetFields.has(name))
          .map(([name, layerValue]) => [
            name,
            {
              value: layerValue,
              kind:
                typeof layerValue === 'string' && !layerValue.trimStart().startsWith('#')
                  ? 'reference'
                  : 'uniform'
            }
          ])
      ) as TextureSetDocument['layers']
      return {
        formatVersion: typeof value.format_version === 'string' ? value.format_version : null,
        layers,
        diagnostics: []
      }
    }

    // The references are often bare names of files beside the texture set, such as `stone_mer`, which
    // the asset store alone can't place.
    const resolveLayerPath = (reference: string) =>
      resolveTextureSetReferencePath(
        reference,
        file.path,
        services.contexts.texture.assetStore,
        services.readBytes
      )

    const references = (document: TextureSetDocument | null) =>
      Object.entries(document?.layers ?? {}).flatMap(([name, layer]) =>
        layer.kind === 'reference' && typeof layer.value === 'string'
          ? [{ name, reference: layer.value }]
          : []
      )
    type MapCandidate = {
      source: string
      revision: number
      document: TextureSetDocument | null
      paths: Map<string, string>
      error: string | null
    }
    const sourceInput = createMemo(
      () => {
        const { source, revision, error, missing } = sourceHandle.resource.read()
        const missingError = missingFileError(sourceHandle.resource, missing)
        return { source, revision, missing, error: missingError ?? error }
      },
      {
        equals: (before, next) =>
          before?.source === next.source &&
          before.revision === next.revision &&
          before.missing === next.missing &&
          before.error === next.error
      }
    )
    // Parsing and reference resolution share one owned async dependency graph.
    const maps = createMemo<MapCandidate | null>(() => {
      const input = sourceInput()
      if (input.revision === 0 || input.missing)
        return input.error
          ? { ...input, document: null, paths: new Map(), error: input.error }
          : null
      const controller = new AbortController()
      onCleanup(() => controller.abort())
      return (async (): Promise<MapCandidate> => {
        try {
          const parsed = await services.parseTextureSet(input.source)
          const document = normalizeParsedDocument(parsed)
          const paths = new Map<string, string>()
          if (document) {
            const resolved = await Promise.all(
              references(document).map(async ({ name, reference }) => ({
                name,
                path: await resolveLayerPath(reference)
              }))
            )
            if (controller.signal.aborted) throw controller.signal.reason
            for (const { name, path } of resolved) if (path) paths.set(name, path)
          }
          return {
            ...input,
            document,
            paths,
            error: document ? null : 'Texture set must contain a valid JSON object.'
          }
        } catch (cause) {
          if (controller.signal.aborted) throw cause
          return {
            ...input,
            document: null,
            paths: new Map(),
            error: cause instanceof Error ? cause.message : String(cause)
          }
        }
      })()
    })
    const admissions = new WeakMap<MapCandidate, Promise<boolean>>()
    const admitMaps = (candidate: MapCandidate): Promise<boolean> => {
      const existing = admissions.get(candidate)
      if (existing) return existing
      const current = () =>
        !disposed &&
        sourceHandle.resource.snapshot().revision === candidate.revision &&
        sourceHandle.resource.snapshot().source === candidate.source
      const admission = (async () => {
        if (!current()) return false
        draft.textureSetDocument = candidate.document
        draft.textureSetParseError = candidate.error
        const textures = new Map([...candidate.paths].map(([name, path]) => [name, texture(path)]))
        draft.maps = textures
        const document = candidate.document
        if (!document) {
          draft.activeLayer = primary ? 'color' : null
          draft.mapRevision++
          publish()
          return false
        }
        const preferred =
          ['color', 'color_unlit'].find(name => document.layers[name]) ??
          [...candidate.paths.keys()][0] ??
          null
        if (!draft.activeLayer || !document.layers[draft.activeLayer]) draft.activeLayer = preferred
        publish()
        await Promise.all([...new Set(textures.values())].map(texture => texture.ensureLoaded()))
        if (!current()) return false
        draft.mapRevision++
        publish()
        return true
      })()
      admissions.set(candidate, admission)
      return admission
    }
    const refreshDocument = async (): Promise<boolean> => {
      if (disposed) return false
      await sourceHandle.resource.flush()
      if (disposed) return false
      const expected = sourceHandle.resource.snapshot()
      try {
        const candidate = await runWithOwner(owner, () =>
          until(
            () => {
              const result = maps()
              return result?.revision === expected.revision && result.source === expected.source
                ? result
                : undefined
            },
            { signal: mapWaiter.signal }
          )
        )
        return admitMaps(candidate)
      } catch (error) {
        if (mapWaiter.signal.aborted) return false
        throw error
      }
    }
    const documentObservation = createLifetime(owner)
    const stopDocumentWatch = documentObservation.dispose
    documentObservation.run(() =>
      createEffect(
        sourceInput,
        () =>
          untrack(() => {
            void refreshDocument()
          }),
        { defer: true }
      )
    )
    const ensureInitialized = async (): Promise<boolean> => {
      if (draft.textureSetDocument) return true
      initialized ??= (async () => {
        await sourceHandle.resource.flush()
        return refreshDocument()
      })().finally(() => {
        initialized = null
      })
      return initialized
    }
    // Resolution itself can need a byte read. A failed lookup is still a
    // linked map and must participate in the next selection or resize.
    const mapFor = async (name: string) => {
      const { maps } = draft
      const layer = draft.textureSetDocument?.layers[name]
      if (maps.has(name)) return maps.get(name)
      if (layer?.kind !== 'reference' || typeof layer.value !== 'string') return
      const resolved = await resolveLayerPath(layer.value)
      if (!resolved || disposed || maps !== draft.maps) return
      if (!maps.has(name)) {
        maps.set(name, texture(resolved))
        draft.mapRevision++
        publish()
      }
      return maps.get(name)
    }
    const ensureLoaded = async (): Promise<boolean> => {
      if (disposed) return false
      if (primary) {
        void ensureInitialized().catch(() => undefined)
        return primary.ensureLoaded()
      }
      if (!(await ensureInitialized())) return false
      if (draft.activeLayer && !activeResource()) await mapFor(draft.activeLayer)
      return activeResource()?.ensureLoaded() ?? false
    }
    const resizeAllLayers = async (
      width: number,
      height: number,
      anchor: ResizeCanvasAnchor = 'center',
      replace?: ResizedMap
    ): Promise<boolean> => {
      if (
        width < 1 ||
        height < 1 ||
        disposed ||
        !(await ensureInitialized()) ||
        !(await refreshDocument())
      )
        return false
      const sourceRevision = sourceHandle.resource.snapshot().revision
      const { maps } = draft
      const isCurrent = () =>
        !disposed &&
        sourceHandle.resource.snapshot().revision === sourceRevision &&
        draft.maps === maps
      for (const { name } of references(draft.textureSetDocument)) {
        if (!maps.has(name) && !(await mapFor(name))) return false
      }
      if (!isCurrent()) return false
      const transaction = store.transactions.create()
      return transaction.owner.run(async () => {
        const resources = [
          ...new Map([...draft.maps].map(([name, texture]) => [texture, name])).entries()
        ]
        await Promise.all(resources.map(([resource]) => resource.ensureLoaded()))
        if (
          !resources.length ||
          !isCurrent() ||
          resources.some(([resource]) => resource.snapshot().value === null)
        )
          return false
        // The editor resized a map that is no longer part of this set.
        if (replace && !resources.some(([resource]) => resource === replace.resource)) return false
        const reservations = resources.map(([resource]) => resource.reserveTransaction())
        let publications: Promise<void>[]
        try {
          await Promise.all(reservations.map(reservation => reservation.ready))
          if (
            !isCurrent() ||
            resources.some(([resource]) => !resource.canStageValue(resource.snapshot().revision))
          )
            return false
          const changes = resources.map(([resource, name]) => ({
            resource,
            next: {
              ...resource.snapshot().value!,
              contentRevision: resource === replace?.resource ? replace.contentRevision : undefined,
              imageData:
                resource === replace?.resource
                  ? replace.imageData
                  : resizeCanvasImageData(
                      resource.snapshot().value!.imageData,
                      width,
                      height,
                      anchor,
                      textureSetMapPadding(name)
                    )
            }
          }))
          for (const { resource, next } of changes)
            resource.stageValue(next, resource.snapshot().revision, transaction)
          publications = resources.map(([resource]) => resource.publishSource())
        } finally {
          for (const reservation of reservations) reservation.release()
        }
        const results = await Promise.allSettled(publications)
        const failures = results
          .filter(result => result.status === 'rejected')
          .map(result => result.reason)
        if (failures.length)
          throw new AggregateError(failures, 'Could not publish resized textures')
        return true
      })
    }

    const selectLayer = async (name: string): Promise<boolean> => {
      if (!(await ensureInitialized())) return false
      const map = await mapFor(name)
      if (
        disposed ||
        !map ||
        !(await map.ensureLoaded()) ||
        disposed ||
        draft.maps.get(name) !== map
      )
        return false
      void ((draft.activeLayer = name), publish(), draft.activeLayer)
      return true
    }

    const updateTextureSetLayer = async (name: string, value: unknown): Promise<boolean> => {
      const current = draft.textureSetDocument
      if (!current || !current.layers[name]) return false
      const normalizedValue =
        typeof value === 'string' && !value.trimStart().startsWith('#') ? value.trim() : value
      const nextKind =
        typeof normalizedValue === 'string' && !normalizedValue.trimStart().startsWith('#')
          ? 'reference'
          : 'uniform'
      const currentLayer = current.layers[name]
      if (
        currentLayer.kind === nextKind &&
        sameTextureSetValue(currentLayer.value, normalizedValue)
      )
        return true
      const committed = await sourceHandle.resource.edit(doc =>
        changesFor(SharedTape.tapeOf(doc), {
          kind: 'set',
          pointer: '/minecraft:texture_set/' + escapePointerSegment(name),
          value: normalizedValue
        })
      )
      if (committed) await refreshDocument()
      return committed
    }

    const valueRead = createMemo(() => readActiveResource()?.value.value ?? null)
    const revisionRead = createMemo(
      () =>
        read().mapRevision +
        (() => {
          read()
          flipbook.read()
          return members()
        })().reduce((total, member) => total + member.revision.value, 0)
    )
    const bytesRead = createMemo(() => readActiveResource()?.bytes.value ?? null)
    const externalBytesRead = createMemo(() => readActiveResource()?.externalBytes.value ?? null)
    const sourceErrorRead = createMemo(
      () =>
        read().textureSetParseError ??
        sourceHandle.resource.error.value ??
        missingFileError(sourceHandle.resource)
    )
    const layerNamesRead = createMemo(() =>
      references(read().textureSetDocument).map(layer => layer.name)
    )
    function layerState(name: string) {
      return (draft.maps.get(name) ?? (name === 'color' ? primary : null))?.snapshot().value
    }
    const resource = {
      ...collection,
      get sourcePaths() {
        return collection.sourcePaths
      },
      filesMoved() {
        // What looks for a map now has the old path, and stops if this is another object.
        draft.maps = new Map(draft.maps)
        draft.mapRevision++
        publish()
      },
      value: resourcePort(valueRead),
      read: () =>
        readActiveResource()?.read() ?? {
          value: null,
          bytes: null,
          externalBytes: null,
          revision: read().mapRevision,
          dirty: collection.dirty.value,
          loading: collection.loading.value,
          error: sourceErrorRead(),
          recovered: false,
          conflict: collection.conflict.value
        },
      updateDerivedValue: (update: (value: TextureResourceState) => TextureResourceState) =>
        activeResource()?.updateDerivedValue(update),
      setError: (message: string | null) => activeResource()?.setError(message),
      snapshot: () =>
        activeResource()?.snapshot() ?? {
          value: null,
          bytes: null,
          externalBytes: null,
          revision: draft.mapRevision,
          dirty: collection.hasUnsavedChangesNow(),
          loading: false,
          error: draft.textureSetParseError,
          recovered: false,
          conflict: false
        },
      revision: resourcePort(revisionRead),
      bytes: resourcePort(bytesRead),
      externalBytes: resourcePort(externalBytesRead),
      observeExternalBytes: (bytes: Uint8Array | null, expectedRevision?: number) =>
        activeResource()?.observeExternalBytes(bytes, expectedRevision) ?? false,
      load: (bytes: Uint8Array) => activeResource()?.load(bytes) ?? Promise.resolve(false),
      applyExternal: (bytes: Uint8Array) =>
        activeResource()?.applyExternal(bytes) ?? Promise.resolve('ignored' as const),
      resolveConflict: (useExternal: boolean, expectedRevision?: number) =>
        activeResource()?.resolveConflict(useExternal, expectedRevision) ?? Promise.resolve(false),
      commit: (next: TextureResourceState, options?: TextureCommitOptions) =>
        activeResource()?.commit(next, options) ?? Promise.resolve(false),
      captureDraft: async () => {
        if (!activeResource()) throw new Error('No texture is selected.')
        return activeResource()!.captureDraft()
      },
      observedDisk: () => activeResource()?.observedDisk() ?? null,
      restoreDraft: (
        bytes: Uint8Array,
        baseline: Uint8Array | null | undefined,
        disk: Uint8Array | null | undefined
      ) => activeResource()?.restoreDraft(bytes, baseline, disk) ?? Promise.resolve(false),
      isTextureSet: true as const,
      textureSetDocument: resourcePort(() => read().textureSetDocument),
      sourceError: resourcePort(sourceErrorRead),
      activeLayer: resourcePort(() => read().activeLayer),
      activeTexture: resourcePort(readActiveResource),
      mapRevision: resourcePort(revisionRead),
      flipbookDocument,
      setFlipbookDocument: flipbook.set,
      layerNames: resourcePort(layerNamesRead),
      sourceDocument: { value: sourceHandle.resource },
      ensureLoaded,
      selectLayer,
      updateTextureSetLayer,
      errorForLayer: (name: string) => {
        const map = draft.maps.get(name)
        if (map) return map.error.value
        const layer = draft.textureSetDocument?.layers[name]
        return layer?.kind === 'reference' ? `Could not find texture map ${layer.value}.` : null
      },
      imageDataForLayer: (name: string) => layerState(name)?.imageData ?? null,
      materialForLayer: (name: string) => {
        const state = layerState(name)
        return state instanceof StudioDelta ? state : (state?.imageData ?? null)
      },
      resizeAllLayers
    } satisfies TextureSetResource

    return resource
  })
  return handle as EditorResourceHandle<TextureSetResource>
}

export function acquireTextureResource(
  path: string,
  store: EditorResourceRegistry
): EditorResourceHandle<TextureResource> {
  const handle = store.acquireAt('texture', path, (identity, file) => {
    const { services } = store
    const flipbook = createFlipbookOwner(store)
    const flipbookDocument = flipbook.document
    // Layer files hold megabytes of pixels that only the studio reads, from their text.
    const layers = createFlipbookOwner(store)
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
          snapshot: () =>
            sidecars.some(owner => Boolean(owner.snapshot()?.hasUnsavedChangesNow?.()))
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
        heldPaths: () => sidecars.flatMap(owner => owner.snapshot()?.path ?? []),
        beforeRevert: async kept => {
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
    const baseCommit = baseResource.commit
    const dispose = baseResource.dispose
    const flush = baseResource.flush
    const close = baseResource.close
    return Object.assign(baseResource, {
      commit: (next: TextureResourceState, options?: TextureCommitOptions) => {
        if (options?.dirty && next.contentRevision !== undefined) {
          history.hintPatch(options.dirty.fromRevision, next.contentRevision, options.dirty.rect)
        }
        return baseCommit(next, options)
      },
      flipbookDocument,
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
          setRejectedLayers(previous =>
            previous === moving ? { ...issue, failed: true } : previous
          )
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
  })
  void handle.resource.ensureLoaded()
  return handle
}

function createFlipbookOwner(store: EditorResourceRegistry) {
  let flipbookHandle: EditorResourceHandle<DocumentResource> | undefined
  let currentDocument: DocumentResource | null = null
  const [read, setDocument] = createSignal(currentDocument as DocumentResource | null)
  const flipbookDocument = resourcePort(read)
  const publishDocument = (next: DocumentResource | null) => {
    currentDocument = next
    runWithOwner(null, () => setDocument(next))
  }
  const set = (jsonPath: string | null) => {
    if (sameDocumentPath(currentDocument?.path, jsonPath)) return currentDocument
    flipbookHandle?.release()
    flipbookHandle = undefined
    publishDocument(null)
    if (!jsonPath) return null
    flipbookHandle = store.acquireDocument(jsonPath)
    publishDocument(flipbookHandle.resource)
    return currentDocument
  }
  return {
    document: flipbookDocument,
    read,
    snapshot: () => currentDocument,
    set,
    dispose() {
      flipbookHandle?.release()
      flipbookHandle = undefined
      publishDocument(null)
    }
  }
}

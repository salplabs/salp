import { encodeTextureFile } from './textureEncode'
import { StudioDelta } from './model/texturePixels'
import { editJsonc, escapePointerSegment, replaceJsoncValue } from '@salplabs/json-source'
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
import type { ReadonlyPort } from '~/runtime/ports'
import type { EditorServices } from '~/workbench/editor/editorDefinitions'
import {
  createProjectBinaryResource,
  createProjectDocumentResource,
  type BinaryResource,
  type DocumentResource
} from '~/workbench/resources/editorResources'
import type {
  EditorResourceHandle,
  EditorResourceRegistry
} from '~/workbench/resources/editorResourceStore'
import type { resourceHistory, TransactionResource } from '@salplabs/ide-core/workspace'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import { createPixelPatchHistory } from './pixelHistory'
import {
  type PixelRect,
  expandHexDigits,
  type FlipbookViewMode,
  type ResolvedFlipbook,
  resizeCanvasImageData,
  type ResizeCanvasAnchor
} from '@salplabs/editor-texture'

import { layerFilePathFor } from '@salplabs/editor-texture/sprite'
import { decodeImageBytes } from '~/shared/image/imageCodec'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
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

type RejectedLayers = {
  path: string
  reason: 'mismatch' | 'invalid' | 'unreadable'
  source?: string
  moving?: boolean
  failed?: boolean
}

export type TextureResource = Omit<BinaryResource<TextureResourceState>, 'commit'> & {
  commit(value: TextureResourceState, options?: TextureCommitOptions): Promise<boolean>
  readonly flipbookDocument: Readonly<ReadonlyPort<DocumentResource<unknown> | null>>
  /** Load the canonical bytes once and share that promise with the pane. */
  ensureLoaded(): Promise<boolean>
  setFlipbookDocument(path: string | null): DocumentResource<unknown> | null
  /** The studio's layer source file, saved and reverted with the texture. */
  readonly layerDocument: Readonly<ReadonlyPort<DocumentResource<unknown> | null>>
  discardUndoBefore(revision: number): void
  setLayerDocument(path: string | null): DocumentResource<unknown> | null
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
  readonly sourceDocument: Readonly<ReadonlyPort<DocumentResource<unknown> | null>>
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
  services: EditorServices,
  primaryTexturePath?: string
): EditorResourceHandle<TextureSetResource> {
  const moved = store
    .forPath(path)
    .find(
      resource => resource.kind === 'collection' && resource.identity.startsWith('texture-set:')
    )
  let identity = moved?.identity ?? `texture-set:${normalizeDocumentPath(path)}`
  if (!moved && store.list().some(resource => resource.identity === identity))
    identity += ':' + crypto.randomUUID()
  const handle = store.acquire(identity, () => {
    // Use one canonical JSON identity for the texture-set source. This lets
    // either opener create the resource first without splitting edits between
    // two document working copies.
    const documentIdentity = `document:json:${normalizeDocumentPath(path)}`
    const sourceHandle = store.acquire(documentIdentity, () =>
      createProjectDocumentResource<unknown>({
        identity: documentIdentity,
        path: () => path,
        // Initial hydration must come from project storage. `readText` may
        // resolve through this same shared document and can therefore expose
        // its empty initial source while the canonical load is still starting.
        // Existing shared documents are reused by the registry, so dirty source
        // content remains authoritative once it already exists.
        load: () =>
          services.readExternalText?.(path) ??
          services.readText?.(path) ??
          Promise.resolve(undefined),
        parse: async source =>
          services.parseTextureSet
            ? await services.parseTextureSet(source)
            : services.parseJsonc
              ? await services.parseJsonc(source)
              : JSON.parse(source),
        services
      })
    ) as EditorResourceHandle<DocumentResource<unknown>>

    const draft = {
      textureSetDocument: null as TextureSetDocument | null,
      textureSetParseError: null as string | null,
      activeLayer: primaryTexturePath ? 'color' : (null as string | null),
      mapPaths: new Map<string, string>(),
      mapRevision: 0
    }
    const [read, setPublication] = createSignal({ ...draft })
    const publish = () => runWithOwner(null, () => setPublication({ ...draft }))
    // Handles retain renamed/removed maps until the collection closes, so its
    // canonical history and unsaved background edits stay reachable.
    const textures = new Map<string, EditorResourceHandle<TextureResource>>()
    let disposed = false
    let initialized: Promise<boolean> | null = null
    const owner = getOwner()
    const mapWaiter = new AbortController()
    onCleanup(() => mapWaiter.abort())
    const texture = (mapPath: string) => {
      if (disposed) throw new Error('The texture set has closed.')
      let handle = textures.get(mapPath)
      if (!handle) {
        handle = acquireTextureResource(mapPath, store, services)
        textures.set(mapPath, handle)
        void (draft.mapRevision++, publish(), draft.mapRevision)
      }
      return handle.resource
    }
    if (primaryTexturePath) texture(primaryTexturePath)
    const activePath = () =>
      draft.activeLayer
        ? (draft.mapPaths.get(draft.activeLayer) ??
          (draft.activeLayer === 'color' || draft.activeLayer === 'color_unlit'
            ? primaryTexturePath
            : null))
        : null
    const activeResource = () => {
      const path = activePath()
      return path ? (textures.get(path)?.resource ?? null) : null
    }
    const readActiveResource = createMemo(() => {
      read()
      return activeResource()
    })
    const flipbook = createFlipbookOwner(store, services)
    const flipbookDocument = flipbook.document
    const members = () => {
      return [
        sourceHandle.resource,
        ...new Set([...textures.values()].map(handle => handle.resource)),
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
        for (const handle of textures.values()) handle.release()
        textures.clear()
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

    const resolveLayerPath = async (reference: string): Promise<string | null> => {
      const assetStore = services.assetStore as PreviewAssetStore | undefined
      if (assetStore) {
        // Bedrock texture-set references are commonly bare names that resolve
        // beside the *.texture_set.json file (for example, "stone_mer").
        // Keep using the shared model/particle resolver, but give it that
        // same-folder candidate explicitly because it otherwise has no
        // directory context for a bare identifier.
        return resolveTextureSetReferencePath(
          reference,
          path,
          assetStore,
          services.readBytes ?? services.readExternalBytes
        )
      }
      return resolveTextureSetReferencePath(
        reference,
        path,
        undefined,
        services.readBytes ?? services.readExternalBytes
      )
    }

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
        const document = sourceHandle.resource.read()
        return { source: document.source, revision: document.revision, error: document.error }
      },
      {
        equals: (before, next) =>
          before?.source === next.source &&
          before.revision === next.revision &&
          before.error === next.error
      }
    )
    // Parsing and reference resolution share one owned async dependency graph.
    const maps = createMemo<MapCandidate | null>(() => {
      const input = sourceInput()
      if (input.revision === 0)
        return input.error
          ? { ...input, document: null, paths: new Map(), error: input.error }
          : null
      const controller = new AbortController()
      onCleanup(() => controller.abort())
      return (async (): Promise<MapCandidate> => {
        try {
          const parsed = services.parseTextureSet
            ? await services.parseTextureSet(input.source)
            : services.parseJsonc
              ? await services.parseJsonc(input.source)
              : JSON.parse(input.source)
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
        draft.mapPaths = candidate.paths
        const document = candidate.document
        if (!document) {
          draft.activeLayer = primaryTexturePath ? 'color' : null
          draft.mapRevision++
          publish()
          return false
        }
        for (const path of candidate.paths.values()) texture(path)
        const preferred =
          ['color', 'color_unlit'].find(name => document.layers[name]) ??
          [...candidate.paths.keys()][0] ??
          null
        if (!draft.activeLayer || !document.layers[draft.activeLayer]) draft.activeLayer = preferred
        publish()
        await Promise.all(
          [...new Set(candidate.paths.values())].map(path => texture(path).ensureLoaded())
        )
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
    const mapPathFor = async (name: string) => {
      const paths = draft.mapPaths
      const layer = draft.textureSetDocument?.layers[name]
      if (paths.has(name)) return paths.get(name)
      if (layer?.kind !== 'reference' || typeof layer.value !== 'string') return
      const resolved = await resolveLayerPath(layer.value)
      if (!resolved || disposed || paths !== draft.mapPaths) return
      if (!paths.has(name)) {
        paths.set(name, resolved)
        texture(resolved)
        draft.mapRevision++
        publish()
      }
      return paths.get(name)
    }
    const ensureLoaded = async (): Promise<boolean> => {
      if (disposed) return false
      if (primaryTexturePath) {
        void ensureInitialized().catch(() => undefined)
        return texture(primaryTexturePath).ensureLoaded()
      }
      if (!(await ensureInitialized())) return false
      if (draft.activeLayer && !activePath()) await mapPathFor(draft.activeLayer)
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
      const paths = draft.mapPaths
      const isCurrent = () =>
        !disposed &&
        sourceHandle.resource.snapshot().revision === sourceRevision &&
        draft.mapPaths === paths
      for (const { name } of references(draft.textureSetDocument)) {
        if (!paths.has(name) && !(await mapPathFor(name))) return false
      }
      if (!isCurrent()) return false
      const transaction = store.transactions.create()
      return transaction.owner.run(async () => {
        const resources = [
          ...new Map(
            [...draft.mapPaths].map(([name, mapPath]) => [texture(mapPath), name])
          ).entries()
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
      const mapPath = await mapPathFor(name)
      if (
        disposed ||
        !mapPath ||
        !(await texture(mapPath).ensureLoaded()) ||
        disposed ||
        draft.mapPaths.get(name) !== mapPath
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
      const committed = await sourceHandle.resource.transform(source =>
        editJsonc(source, file =>
          replaceJsoncValue(
            file,
            '/minecraft:texture_set/' + escapePointerSegment(name),
            normalizedValue
          )
        )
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
      () => read().textureSetParseError ?? sourceHandle.resource.error.value
    )
    const layerNamesRead = createMemo(() =>
      references(read().textureSetDocument).map(layer => layer.name)
    )
    function layerState(name: string) {
      const mapPath = draft.mapPaths.get(name) ?? (name === 'color' ? primaryTexturePath : null)
      return mapPath ? textures.get(mapPath)?.resource.snapshot().value : null
    }
    const resource = {
      ...collection,
      get sourcePaths() {
        return collection.sourcePaths
      },
      remapPath(from: string, to: string) {
        const remap = (value: string) => {
          const suffix = documentPathSuffix(value, from)
          return suffix === null ? value : to + suffix
        }
        path = remap(path)
        if (primaryTexturePath) primaryTexturePath = remap(primaryTexturePath)
        void (
          (draft.mapPaths = new Map(
            [...draft.mapPaths].map(([name, path]) => [name, remap(path)])
          )),
          publish(),
          draft.mapPaths
        )
        const handles = [...textures.values()]
        textures.clear()
        for (const handle of handles) textures.set(remap(handle.resource.sourcePaths![0]!), handle)
        void (draft.mapRevision++, publish(), draft.mapRevision)
      },
      value: {
        get value() {
          return valueRead()
        }
      },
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
          dirty: collection.hasUnsavedChanges(),
          loading: false,
          error: draft.textureSetParseError,
          recovered: false,
          conflict: false
        },
      revision: {
        get value() {
          return revisionRead()
        }
      },
      bytes: {
        get value() {
          return bytesRead()
        }
      },
      externalBytes: {
        get value() {
          return externalBytesRead()
        }
      },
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
      textureSetDocument: {
        get value() {
          return read().textureSetDocument
        }
      },
      sourceError: {
        get value() {
          return sourceErrorRead()
        }
      },
      activeLayer: {
        get value() {
          return read().activeLayer
        }
      },
      activeTexture: {
        get value() {
          return readActiveResource()
        }
      },
      mapRevision: {
        get value() {
          return revisionRead()
        }
      },
      flipbookDocument,
      setFlipbookDocument: flipbook.set,
      layerNames: {
        get value() {
          return layerNamesRead()
        }
      },
      sourceDocument: { value: sourceHandle.resource },
      ensureLoaded,
      selectLayer,
      updateTextureSetLayer,
      errorForLayer: (name: string) => {
        const path = draft.mapPaths.get(name)
        if (path) return textures.get(path)?.resource.error.value ?? null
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
  store: EditorResourceRegistry,
  services: EditorServices
): EditorResourceHandle<TextureResource> {
  const moved = store
    .forPath(path)
    .find(resource => resource.kind === 'binary' && resource.identity.startsWith('texture:'))
  let identity = moved?.identity ?? `texture:${normalizeDocumentPath(path)}`
  if (!moved && store.list().some(resource => resource.identity === identity))
    identity += ':' + crypto.randomUUID()
  const handle = store.acquire(identity, () => {
    const flipbook = createFlipbookOwner(store, services)
    const flipbookDocument = flipbook.document
    // Layer files hold megabytes of pixels that only the studio reads, from their text.
    const layers = createFlipbookOwner(store, services, async () => null)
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
        path,
        clone: receiveTexture,
        overlayDelay: value => (value instanceof StudioDelta ? 100 : 0),
        equals: sameTextureContent,
        history,
        additionalChanges: {
          read: () => sidecars.some(owner => Boolean(owner.read()?.dirty.value)),
          snapshot: () => sidecars.some(owner => Boolean(owner.snapshot()?.hasUnsavedChanges?.()))
        },
        decode: async bytes => ({
          imageData: await decodeImageBytes(baseResource.sourcePaths![0]!, bytes)
        }),
        encode: async state => {
          return encodeTextureFile(baseResource.sourcePaths![0]!, state, encoding.signal)
        },
        services,
        afterSave: async () => {
          await flushLayerSyncs()
          for (const owner of sidecars) {
            const document = owner.snapshot()
            if (document?.hasUnsavedChanges?.()) await document.save()
          }
        },
        beforeRevert: async () => {
          for (const sync of layerSyncs) sync.cancel()
          let reverted = true
          for (const owner of sidecars) {
            const document = owner.snapshot()
            if (document?.hasUnsavedChanges?.() && !(await document.revert())) reverted = false
          }
          // A kept sidecar draft keeps the texture dirty; fail the discard visibly.
          if (!reverted) {
            throw new Error(
              `Could not discard flipbook changes for ${baseResource.sourcePaths![0]}.`
            )
          }
        }
      })
    let initialLoad: Promise<boolean> | null = null
    const ensureLoaded = () => {
      if (baseResource.snapshot().value !== null) return Promise.resolve(true)
      if (!services.readBytes) return Promise.resolve(false)
      initialLoad ??= services
        .readBytes(baseResource.sourcePaths![0]!)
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
      rejectedLayers,
      setRejectedLayers,
      async trashRejectedLayers(issue: RejectedLayers) {
        const current = () => layerFilePathFor(baseResource.sourcePaths![0]!) === issue.path
        if (movingLayers || !current() || rejectedLayers() !== issue) return
        movingLayers = true
        const moving = { ...issue, moving: true }
        setRejectedLayers(moving)
        try {
          if (!services.deleteFile) throw new Error('Trash is unavailable.')
          // A failed read could mean this path is a directory. Only move a
          // readable file, and compare its contents when we have the original.
          const read = services.readExternalText ?? services.readText
          const source = await read?.(issue.path)
          if (
            source === undefined ||
            !current() ||
            (issue.source !== undefined && source !== issue.source)
          )
            throw new Error('Could not verify the saved layers.')
          await services.deleteFile(issue.path)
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

function createFlipbookOwner(
  store: EditorResourceRegistry,
  services: EditorServices,
  parse: (source: string) => Promise<unknown> = async source =>
    services.parseJsonc ? await services.parseJsonc(source) : JSON.parse(source)
) {
  let flipbookHandle: EditorResourceHandle<DocumentResource<unknown>> | undefined
  let currentDocument: DocumentResource<unknown> | null = null
  const [read, setDocument] = createSignal(currentDocument as DocumentResource<unknown> | null)
  const flipbookDocument = {
    get value() {
      return read()
    }
  }
  const publishDocument = (next: DocumentResource<unknown> | null) => {
    currentDocument = next
    runWithOwner(null, () => setDocument(next))
  }
  const set = (jsonPath: string | null) => {
    const normalized = jsonPath ? normalizeDocumentPath(jsonPath) : null
    if (
      currentDocument?.sourcePaths?.[0] &&
      normalizeDocumentPath(currentDocument.sourcePaths[0]) === normalized
    ) {
      return currentDocument
    }
    flipbookHandle?.release()
    flipbookHandle = undefined
    publishDocument(null)
    if (!jsonPath) return null
    const jsonIdentity = `document:json:${normalized}`
    const canRead = Boolean(services.readExternalText || services.readText)
    const readSidecar = () =>
      services.readExternalText ? services.readExternalText(jsonPath) : services.readText!(jsonPath)
    /** Optional sidecar: missing on disk is empty, not an error. */
    const readOptional = async (): Promise<string | undefined> => {
      if (!canRead) return undefined
      try {
        return await readSidecar()
      } catch (cause) {
        if (isMissingFile(cause)) return undefined
        throw cause
      }
    }
    /**
     * Revert clears the draft only for a confirmed missing file. An unavailable
     * reader or an empty read result must not discard unsaved sidecar edits.
     */
    const readForRevert = async (): Promise<string | undefined> => {
      if (!canRead) throw new Error(`Text lookup is not available for ${jsonPath}.`)
      let source: string | undefined
      try {
        source = await readSidecar()
      } catch (cause) {
        if (isMissingFile(cause)) return undefined
        throw cause
      }
      if (source === undefined) throw new Error(`Could not read ${jsonPath}.`)
      return source
    }
    flipbookHandle = store.acquire(jsonIdentity, () =>
      createProjectDocumentResource({
        identity: jsonIdentity,
        path: () => jsonPath,
        // No initial source: a file that does not exist yet has never been
        // observed on disk, so its first save creates it instead of conflicting.
        load: readOptional,
        // Discard/revert uses the same missing-file rule as load. As an optional
        // file, a confirmed absent read clears the never-saved draft instead of
        // failing the texture discard.
        revert: readForRevert,
        optional: true,
        parse,
        services
      })
    ) as EditorResourceHandle<DocumentResource<unknown>>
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

export function isMissingFile(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null) return false
  const { name, code, message } = cause as { name?: unknown; code?: unknown; message?: unknown }
  return (
    name === 'NotFoundError' ||
    code === 'not-found' ||
    code === 'ENOENT' ||
    (typeof message === 'string' && /not found|no such file|ENOENT/i.test(message))
  )
}

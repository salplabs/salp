import { createTextureFile } from './textureFile'
import { StudioDelta } from './model/texturePixels'
import { escapePointerSegment } from '@salplabs/json-source'
import { changesFor, SharedTape } from '@salplabs/json-source/tape'
import { createMemo, createSignal, createEffect, runWithOwner } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import type { ReadonlyPort } from '~/workbench/resources/ports'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import type {
  EditorResourceHandle,
  EditorResourceRegistry
} from '~/workbench/resources/editorResourceStore'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import { missingFileError } from '~/workbench/resources/resourceAccess'
import { resourcePort } from '~/workbench/resources/resourcePort'
import { resizeCanvasImageData, type ResizeCanvasAnchor } from '@salplabs/editor-texture'

import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  type TextureSetDocument,
  normalizeParsedDocument,
  references,
  resolveTextureSetReferencePath,
  sameTextureSetValue
} from './textureSetDocument'
import { textureSetMapPadding } from './textureResourceValues'

export type TextureResourceState = {
  imageData: ImageData
  /** Monotonic editor-side revision for persisted pixel content. */
  contentRevision?: number
}

export type TextureResource = ReturnType<typeof createTextureFile>

export type TextureSetResource = Omit<
  ReturnType<typeof createResourceCollection<TextureResourceState>>,
  'read' | 'snapshot' | 'setValue'
> & {
  ensureLoaded(): Promise<boolean>
  filesMoved(): void
  readonly isTextureSet: true
  readonly textureSetDocument: Readonly<ReadonlyPort<TextureSetDocument | null>>
  readonly sourceError: Readonly<ReadonlyPort<string | null>>
  readonly activeLayer: Readonly<ReadonlyPort<string | null>>
  /** The active map's own texture resource; the studio paints it directly. */
  readonly activeTexture: Readonly<ReadonlyPort<TextureResource | null>>
  readonly layerNames: ReadonlyPort<string[]>
  readonly sourceDocument: DocumentResource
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
  return store.acquireAt('texture-set', path, (identity, file) => {
    const { services } = store
    const sourceHandle = store.acquireDocument(path)
    const source = sourceHandle.resource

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
    const documentObservation = createLifetime()
    let loading: { input: SetInput; done: PromiseWithResolvers<boolean> } | undefined
    const texture = (mapPath: string) => {
      if (disposed) throw new Error('The texture set has closed.')
      let handle = textures.find(({ resource }) =>
        sameDocumentPath(resource.sourcePaths?.[0], mapPath)
      )
      if (!handle) {
        handle = acquireTextureResource(mapPath, store)
        textures.push(handle)
        draft.mapRevision++
        publish()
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
    const members = () => [source, ...textures.map(handle => handle.resource)]
    const readMembers = () => {
      read()
      return members()
    }
    const collection = createResourceCollection<TextureResourceState>(
      identity,
      members,
      () => {
        disposed = true
        loading?.done.resolve(false)
        loading = undefined
        documentObservation.dispose()
        sourceHandle.release()
        for (const handle of textures.splice(0)) handle.release()
      },
      readMembers
    )

    // The references are often bare names of files beside the texture set, such as `stone_mer`, which
    // the asset store alone can't place.
    const resolveLayerPath = (reference: string) =>
      resolveTextureSetReferencePath(
        reference,
        file.path,
        services.contexts.texture.assetStore,
        services.readBytes
      )

    function inputOf({
      source: text,
      revision,
      error,
      missing
    }: ReturnType<DocumentResource['snapshot']>) {
      return { source: text, revision, missing, error: missingFileError(source, missing) ?? error }
    }
    type SetInput = ReturnType<typeof inputOf>
    function sameInput(before: SetInput | undefined, next: SetInput) {
      return (
        before?.source === next.source &&
        before.revision === next.revision &&
        before.missing === next.missing &&
        before.error === next.error
      )
    }

    async function loadMaps(input: SetInput) {
      const current = () => loading?.input === input && sameInput(input, inputOf(source.snapshot()))
      let document: TextureSetDocument | null = null
      let error = input.error
      const maps = new Map<string, TextureResource>()
      if (input.revision && !input.missing) {
        let paths: (string | null)[] = []
        let layers: ReturnType<typeof references> = []
        try {
          document = normalizeParsedDocument(await services.parseTextureSet(input.source))
          if (!current()) return false
          error = document ? null : 'Texture set must contain a valid JSON object.'
          layers = references(document)
          paths = await Promise.all(layers.map(layer => resolveLayerPath(layer.reference)))
        } catch (cause) {
          document = null
          error = cause instanceof Error ? cause.message : String(cause)
        }
        if (!current()) return false
        for (const [index, path] of paths.entries()) {
          if (path) maps.set(layers[index]!.name, texture(path))
        }
      }
      draft.textureSetDocument = document
      draft.textureSetParseError = error
      draft.maps = maps
      if (!document) {
        draft.activeLayer = primary ? 'color' : null
      } else {
        if (!draft.activeLayer || !document.layers[draft.activeLayer])
          draft.activeLayer =
            ['color', 'color_unlit'].find(name => document.layers[name]) ??
            maps.keys().next().value ??
            null
        publish()
        await Promise.all([...new Set(maps.values())].map(texture => texture.ensureLoaded()))
        if (!current()) return false
      }
      draft.mapRevision++
      publish()
      return !!document
    }

    // Commands and the document watcher share the work for one source version.
    // A superseded operation can finish even if an old lookup never returns.
    async function refreshDocument(): Promise<boolean> {
      if (disposed) return false
      await source.flush()
      if (disposed) return false
      const input = inputOf(source.snapshot())
      if (loading && sameInput(loading.input, input)) return loading.done.promise
      loading?.done.resolve(false)
      const done = Promise.withResolvers<boolean>()
      loading = { input, done }
      void loadMaps(input).then(done.resolve, done.reject)
      return done.promise
    }
    documentObservation.run(() => {
      const input = createMemo(() => inputOf(source.read()), { equals: sameInput })
      createEffect(input, version => {
        if (version.revision || version.error) void refreshDocument()
      })
    })
    const ensureInitialized = async () => !!draft.textureSetDocument || refreshDocument()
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
      if (width < 1 || height < 1 || disposed || !(await refreshDocument())) return false
      const sourceRevision = source.snapshot().revision
      const { maps } = draft
      const isCurrent = () =>
        !disposed && source.snapshot().revision === sourceRevision && draft.maps === maps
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
      draft.activeLayer = name
      publish()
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
      const committed = await source.edit(doc =>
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
        read().mapRevision + members().reduce((total, member) => total + member.revision.value, 0)
    )
    const sourceErrorRead = createMemo(
      () => read().textureSetParseError ?? source.error.value ?? missingFileError(source)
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
      revision: resourcePort(revisionRead),
      isTextureSet: true as const,
      textureSetDocument: resourcePort(() => read().textureSetDocument),
      sourceError: resourcePort(sourceErrorRead),
      activeLayer: resourcePort(() => read().activeLayer),
      activeTexture: resourcePort(readActiveResource),
      layerNames: resourcePort(layerNamesRead),
      sourceDocument: source,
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
}

export function acquireTextureResource(
  path: string,
  store: EditorResourceRegistry
): EditorResourceHandle<TextureResource> {
  const handle = store.acquireAt('texture', path, (identity, file) =>
    createTextureFile(store, identity, file)
  )
  void handle.resource.ensureLoaded()
  return handle
}

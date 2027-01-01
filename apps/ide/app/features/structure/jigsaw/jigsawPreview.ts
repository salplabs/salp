import { valueOf } from '@salplabs/json-source/tape'
import { noServices, type EditorServices } from '~/workbench/resources/editorServices'
import { hasRunningWorkNow } from '~/workbench/resources/resourcePendingWork'
import { cloneState, equalState, type StructureResourceState } from '../structurePreviewState'
import type { McStructurePreview } from '@salplabs/ide-runtime/protocol'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import type { OpenFile } from '~/workbench/resources/openFiles'
import type { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { createProjectBinaryResource } from '~/workbench/resources/binaryResource'
import type { StructureResource, JigsawAssembly, JigsawPreviewOptions } from '../structureResource'

function packRootForJigsawPath(path: string): string | null {
  const segments = path.split('/')
  const markerIndex = segments.findIndex(
    segment =>
      segment === 'worldgen' ||
      segment === 'blocks' ||
      segment === 'features' ||
      segment === 'structures'
  )
  return markerIndex < 0 ? null : segments.slice(0, markerIndex).join('/')
}

function isJigsawPreviewDependency(path: string, sourcePath: string): boolean {
  const normalized = normalizeDocumentPath(path)
  const sourceRoot = packRootForJigsawPath(normalizeDocumentPath(sourcePath))
  const changedRoot = packRootForJigsawPath(normalized)
  if (sourceRoot !== null && changedRoot !== null && sourceRoot !== changedRoot) return false
  return (
    normalized === 'config.json' ||
    /(?:^|\/)(?:worldgen\/(?:structures|template_pools|processors|structure_sets)\/.*|blocks(?:\/.*)?|features(?:\/.*)?)\.jsonc?$/i.test(
      normalized
    ) ||
    /(?:^|\/)structures\/.*\.mcstructure$/i.test(normalized)
  )
}

/**
 * Open a short-lived session over the assembled structure so the jigsaw
 * renders through the same region meshes as `.mcstructure` files.
 */
async function renderableJigsawPreview(
  result: { preview: McStructurePreview; structure?: Uint8Array },
  services: EditorServices,
  signal?: AbortSignal
): Promise<McStructurePreview> {
  signal?.throwIfAborted()
  if (!result.structure?.byteLength) return result.preview
  const session = await services.openMcstructureSession(result.structure)
  try {
    signal?.throwIfAborted()
    const initial = await session.preview()
    const regionCount =
      Math.ceil(initial.size.x / 32) *
      Math.ceil(initial.size.y / 32) *
      Math.ceil(initial.size.z / 32)
    if (!session.subscribePreview || !initial.regions || initial.regions.length >= regionCount)
      return initial
    // This session is short-lived, so keep it alive until every bounded
    // geometry batch arrives. Returning the initial header would close the
    // session before assembled jigsaws have any renderable regions.
    return await new Promise<McStructurePreview>((resolve, reject) => {
      let stop: (() => void) | undefined
      let settled = false
      const finish = (preview?: McStructurePreview, error?: unknown) => {
        if (settled) return
        settled = true
        try {
          stop?.()
        } catch (cleanup) {
          error = error
            ? new AggregateError([error, cleanup], 'Jigsaw hydration and cleanup failed', {
                cause: error
              })
            : cleanup
          preview = undefined
        }
        signal?.removeEventListener('abort', aborted)
        if (preview) resolve(preview)
        else reject(error)
      }
      const aborted = () => finish(undefined, signal?.reason)
      signal?.addEventListener('abort', aborted, { once: true })
      if (signal?.aborted) {
        aborted()
        return
      }
      try {
        stop = session.subscribePreview!(
          (preview, complete) => {
            if (complete || (preview.regions?.length ?? 0) >= regionCount) finish(preview)
          },
          error => finish(undefined, error)
        )
        if (settled) stop()
      } catch (error) {
        finish(undefined, error)
      }
    })
  } finally {
    await session.close()
  }
}

export function createJigsawPreview(
  identity: string,
  file: OpenFile,
  resources: EditorResourceRegistry
): StructureResource {
  const { services } = resources
  let previewRevision = 0
  const options: JigsawPreviewOptions = { seed: 0, maxDepth: null }
  let pathGeneration = 0
  let renderAbort: AbortController | undefined
  const pathRemaps: Array<{ from: string; to: string }> = []
  const resolvePath = (sourcePath: string) => {
    for (const { from, to } of pathRemaps) {
      const suffix = documentPathSuffix(sourcePath, from)
      if (suffix !== null) sourcePath = `${to}${suffix}`
    }
    return sourcePath
  }
  const resource = createProjectBinaryResource<StructureResourceState>({
    identity,
    file,
    // Nothing is stored in a preview.
    services: noServices,
    publishBinaryOverlay: false,
    encodeOnCommit: false,
    decode: async () => {
      const signal = renderAbort?.signal
      // The language session assembles from its index: its jigsaw files,
      // unsaved buffers included, and the structure bytes it holds.
      const result = await services.assembleJigsawPreview({
        sourcePath: file.path,
        seed: options.seed,
        maxDepth: options.maxDepth
      })
      return {
        bytes: new Uint8Array(),
        preview: await renderableJigsawPreview(result, services, signal),
        contentRevision: ++previewRevision,
        diagnostics: result.diagnostics,
        jigsawPieceCount: result.pieceCount,
        jigsaw: {
          seed: options.seed,
          structurePath: result.structurePath ?? null,
          maxDepth: options.maxDepth,
          graph: result.graph ?? null,
          pieces: result.pieces ?? [],
          connectors: result.connectors ?? [],
          relatedPaths: result.relatedPaths ?? [],
          error: result.error ?? null
        }
      }
    },
    encode: async state => state.bytes,
    clone: cloneState,
    equals: equalState
  }) as StructureResource
  let navigation:
    | {
        assembly: JigsawAssembly | undefined
        generation: number
        paths: readonly string[]
      }
    | undefined
  resource.navigationPaths = () => {
    const assembly = resource.value.value?.jigsaw
    if (
      !navigation ||
      navigation.assembly !== assembly ||
      navigation.generation !== pathGeneration
    ) {
      navigation = {
        assembly,
        generation: pathGeneration,
        paths: [
          ...new Set(
            [file.path, ...(assembly?.relatedPaths ?? [])].map(entry =>
              resolvePath(normalizeDocumentPath(entry))
            )
          )
        ]
      }
    }
    return navigation.paths
  }
  const load = resource.load
  resource.load = async bytes => {
    if (!active) return false
    renderAbort?.abort()
    renderAbort = new AbortController()
    const generation = pathGeneration
    const loaded = await load(bytes)
    // A current graph names current files. Old path aliases must not capture
    // a newly-created document at a previously renamed location.
    if (loaded && generation === pathGeneration) pathRemaps.length = 0
    return loaded
  }
  // Coalesce bursts (an editor write touches several files) into one load.
  let reloadTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleReload = () => {
    if (reloadTimer) clearTimeout(reloadTimer)
    reloadTimer = setTimeout(() => {
      reloadTimer = null
      void resource.load(new Uint8Array()).catch(() => undefined)
    }, 60)
  }
  const unsubscribeProjectChanges = services.subscribeProjectChanges(changedPath => {
    if (!isJigsawPreviewDependency(changedPath, file.path)) return
    scheduleReload()
  })
  let renaming = false
  let active = true
  resource.prepareRename = () => {
    if (hasRunningWorkNow(resource))
      throw new Error('Wait for the Structure editor to finish its edit before renaming files.')
    if (renaming) throw new Error('Wait for the file rename to finish before renaming more files.')
    renaming = true
    let released = false
    return () => {
      if (released) return
      released = true
      renaming = false
    }
  }
  resource.assertCanEditFiles = () => {
    if (!active) throw new Error('Structure editor is closed.')
    if (renaming)
      throw new Error('Wait for the file rename to finish before editing the Structure.')
  }
  const pathRemapListeners = new Set<(from: string, to: string) => void>()
  resource.subscribePathRemap = listener => {
    pathRemapListeners.add(listener)
    return () => {
      pathRemapListeners.delete(listener)
    }
  }
  const dispose = resource.dispose
  const close = resource.close
  const stopRendering = () => {
    if (!active) return
    active = false
    renderAbort?.abort()
    pathRemapListeners.clear()
    if (reloadTimer) clearTimeout(reloadTimer)
    unsubscribeProjectChanges()
  }
  resource.close = async () => {
    stopRendering()
    await close?.()
  }
  resource.dispose = () => {
    stopRendering()
    dispose()
  }
  resource.configureJigsaw = async next => {
    if (next.seed !== undefined) options.seed = Math.max(0, Math.trunc(next.seed)) >>> 0
    if (next.maxDepth !== undefined)
      options.maxDepth =
        next.maxDepth === null ? null : Math.max(0, Math.min(20, Math.trunc(next.maxDepth)))
    return resource.load(new Uint8Array())
  }
  // The assembly names files that aren't open, and Rust knows their new names only later.
  resource.filesMoved = (from, to) => {
    pathGeneration++
    pathRemaps.push({ from, to })
    for (const listener of pathRemapListeners) listener(from, to)
    scheduleReload()
  }
  resource.jigsawOptions = () => ({ ...options })
  resource.jigsawFiles = {
    resolvePath,
    readText: target => services.readText(resolvePath(target)),
    parseJsonc: async source => services.parseJsonc(source),
    readOpenJson: async target => {
      const doc = resources.documentAt(resolvePath(target))
      if (!doc) return undefined
      await doc.flush?.()
      return doc.document.text.length ? valueOf(doc.document, doc.document) : {}
    }
  }
  resource.applyEdits = async () => false
  resource.resize = async () => false
  resource.revert = async () => resource.load(new Uint8Array())
  void resource.load(new Uint8Array()).catch(() => undefined)
  return resource
}

import {
  beginOwnershipClose,
  createGenerationGate,
  finishOwnershipClose,
  initialOwnership,
  ownershipAcceptsWork
} from '@salpland/task-queue'
import { HostFailure } from '@salpland/ide-runtime/protocol'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import type {
  JigsawGraph,
  JigsawPlacedConnector,
  JigsawPlacedPiece,
  JigsawPreviewDiagnostic,
  McStructureEdit,
  McStructurePreview,
  McStructureSize,
  McStructureSession
} from '@salpland/ide-runtime/protocol'
import { valueOf } from '@salpland/json-source/tape'
import {
  createProjectBinaryResource,
  type BinaryResource,
  type DocumentResource
} from '~/workbench/resources/editorResources'
import type { EditorServices } from '~/workbench/editor/editorDefinitions'
import type {
  EditorResourceRegistry,
  EditorResourceHandle
} from '~/workbench/resources/editorResourceStore'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { hasPendingResourceWork } from '~/workbench/resources/resourcePendingWork'
import type { PreviewAssetStore } from '~/shared/preview/assetStore'

export type StructurePreviewContext = {
  /** Project index revision: changes when the layered index becomes ready or reindexes. */
  revision?: () => number
  vanillaVersion?: import('@salpland/protocol').VanillaVersion
  readBytes: (path: string) => Promise<Uint8Array>
  assetStore?: PreviewAssetStore
  /** The namespace new identifiers of this project take. */
  projectNamespace?: () => string | null
  /** The layered index's world block library. */
  requestWorldBlocks?: () => Promise<import('@salpland/ide-runtime/browser').WorldBlocks>
  /** Block texture tiles for a batch of references, decoded by the service. */
  requestBlockTextures?: import('@salpland/ide-runtime/browser').RequestBlockTextures
}

type StructureResourceState = {
  bytes: Uint8Array
  preview: McStructurePreview
  /** Changes while a retained Rust session is dirty; bytes update on save. */
  contentRevision: number
  /** Pack-index and approximation diagnostics for generated jigsaw previews. */
  diagnostics?: JigsawPreviewDiagnostic[]
  /** Number of assembled pieces, only present for a jigsaw preview. */
  jigsawPieceCount?: number
  jigsaw?: JigsawAssembly
}

/** Jigsaw-only assembly data that editors draw and edit against. */
export type JigsawAssembly = {
  seed: number
  structurePath: string | null
  maxDepth: number | null
  graph: JigsawGraph | null
  pieces: JigsawPlacedPiece[]
  connectors: JigsawPlacedConnector[]
  /** The previewed feature's jigsaw files, from its feature group. */
  relatedPaths: string[]
  /** Why assembly failed; the preview is then empty. */
  error: string | null
}

type JigsawPreviewOptions = { seed: number; maxDepth: number | null }

function clonePreview(preview: McStructurePreview): McStructurePreview {
  const cloneIndices = (indices: number[] | Int32Array | undefined) =>
    indices instanceof Int32Array ? indices : indices ? [...indices] : undefined
  return {
    sceneGeneration: preview.sceneGeneration,
    // Region payloads are immutable. Shallow-copy the directory for history,
    // while preserving unchanged region identity across local patches.
    regions: preview.regions ? [...preview.regions] : undefined,
    size: { ...preview.size },
    palette: preview.palette.map(block => ({
      name: block.name,
      version: block.version,
      states: { ...block.states }
    })),
    faces: preview.faces?.map(face => ({ ...face })),
    pickBlocks: preview.pickBlocks?.map(block => ({ ...block })),
    secondaryPickBlocks: preview.secondaryPickBlocks?.map(block => ({ ...block })),
    quads: preview.quads?.map(quad => ({ ...quad })),
    secondaryQuads: preview.secondaryQuads?.map(quad => ({ ...quad })),
    blockIndices: cloneIndices(preview.blockIndices),
    primaryBlockIndices: cloneIndices(preview.primaryBlockIndices),
    secondaryBlockIndices: cloneIndices(preview.secondaryBlockIndices),
    entities: preview.entities?.map(entity => ({
      identifier: entity.identifier,
      position: [...entity.position] as [number, number, number],
      rotation: entity.rotation ? ([...entity.rotation] as [number, number]) : undefined
    }))
  }
}

function cloneState(state: StructureResourceState): StructureResourceState {
  return {
    bytes: new Uint8Array(state.bytes),
    preview: clonePreview(state.preview),
    contentRevision: state.contentRevision,
    diagnostics: state.diagnostics?.map(diagnostic => ({ ...diagnostic })),
    jigsawPieceCount: state.jigsawPieceCount,
    // Assembly data is replaced wholesale on every reload, never mutated.
    jigsaw: state.jigsaw
  }
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/** Coalesce a paint stroke into one overlay publication. */
const OVERLAY_DELAY_MS = 250

function equalState(left: StructureResourceState, right: StructureResourceState): boolean {
  return left.contentRevision === right.contentRevision && sameBytes(left.bytes, right.bytes)
}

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

export type StructureResource = BinaryResource<StructureResourceState> & {
  applyEdits: (edits: McStructureEdit[]) => Promise<boolean>
  readBlocks?: McStructureSession['readBlocks']
  resize: (size: McStructureSize) => Promise<boolean>
  /** Wait for the file's first read; false when it could not be read. */
  ensureLoaded?: () => Promise<boolean>
  /** Jigsaw previews only: reassemble with another seed or depth. */
  configureJigsaw?: (options: Partial<JigsawPreviewOptions>) => Promise<boolean>
  jigsawOptions?: () => JigsawPreviewOptions
  /** Jigsaw previews only: project files the jigsaw editor reads. */
  jigsawFiles?: JigsawFileAccess
  /** Keep pane-local file undo steps and selection bound to renamed sources. */
  subscribePathRemap?: (listener: (from: string, to: string) => void) => () => void
  /** Refuse new Jigsaw writes while its source paths are being moved. */
  assertCanEditFiles?: () => void
}

type JigsawFileAccess = {
  /** Resolve only snapshots belonging to the preview generation before the latest rename. */
  resolvePath?: (path: string) => string
  readText: (path: string) => Promise<string>
  parseJsonc: (source: string) => Promise<unknown>
  /** Read parsed JSON directly from an open document's shared tape, if the file is open. */
  readOpenJson?: (path: string) => Promise<unknown | undefined>
}

let structureResourceSequence = 0

/** A renamed source retains one registry owner; recreating its old path gets another. */
function structureResourceIdentity(
  path: string,
  family: 'structure' | 'jigsaw-preview',
  resources: EditorResourceRegistry
): string {
  const moved = resources
    .forPath(path)
    .find(resource => resource.kind === 'binary' && resource.identity.startsWith(`${family}:`))
  let identity = moved?.identity ?? `${family}:${normalizeDocumentPath(path)}`
  if (!moved && resources.list().some(resource => resource.identity === identity))
    identity = `${identity}:instance:${++structureResourceSequence}`
  return identity
}

export function acquireStructureResource(
  path: string,
  resources: EditorResourceRegistry,
  services: EditorServices
): EditorResourceHandle<StructureResource> {
  const identity = structureResourceIdentity(path, 'structure', resources)
  return resources.acquire(identity, () => {
    if (!services.openMcstructureSession) throw new Error('Structure sessions are not available.')
    let session: McStructureSession | null = null
    let stagedSession: { bytes: Uint8Array; session: McStructureSession } | null = null
    let sessionFailure: unknown
    let unsubscribePreview: (() => void) | undefined
    const resource = createProjectBinaryResource<StructureResourceState>({
      identity,
      path: () => path,
      services: { ...services, subscribeBytes: undefined },
      publishBinaryOverlay: false,
      encodeOnCommit: false,
      decode: async bytes => {
        sessionFailure = undefined
        try {
          await releaseStagedSession()
          const next = await services.openMcstructureSession!(new Uint8Array(bytes))
          try {
            const preview = await next.preview()
            stagedSession = { bytes: new Uint8Array(bytes), session: next }
            return { bytes: new Uint8Array(bytes), preview, contentRevision: 0 }
          } catch (error) {
            try {
              await next.close()
            } catch (cleanup) {
              throw new AggregateError([error, cleanup], 'Structure decoding and cleanup failed', {
                cause: cleanup
              })
            }
            throw error
          }
        } catch (error) {
          sessionFailure = error
          throw error
        }
      },
      encode: async () => {
        return requireSession().write()
      },
      clone: cloneState,
      equals: equalState
      // Retained sessions need external changes to pass through the wrapper
      // below so a clean reload also replaces the Rust-owned session. The
      // generic binary resource cannot see that session closure.
    }) as StructureResource
    let editTail: Promise<unknown> = Promise.resolve()
    const editGate = createGenerationGate()
    let ownership = initialOwnership()
    let renameCompletion: Promise<void> | null = null
    let closeTail: Promise<void> | null = null
    let pending = 0
    let renameReservations = 0
    const failures = new Set<unknown>()
    const closedFailure = () =>
      new HostFailure({
        code: 'closed',
        message: 'Structure resource is closed',
        paths: [path],
        causes: []
      })
    const isClosing = () => !ownershipAcceptsWork(ownership)
    const isClosed = () => ownership.phase === 'closed'
    function requireSession(): McStructureSession {
      if (!session) throw new Error('Structure session is not available.')
      return session
    }
    const closeSession = async () => {
      unsubscribePreview?.()
      unsubscribePreview = undefined
      const previous = session
      session = null
      await previous?.close()
    }
    async function releaseStagedSession() {
      const staged = stagedSession
      stagedSession = null
      await staged?.session.close()
    }
    const commit = resource.commit
    const installSession = async (bytes: Uint8Array, epoch: number) => {
      await closeSession()
      const staged = stagedSession
      stagedSession = null
      if (staged && !sameBytes(staged.bytes, bytes)) await staged.session.close()
      const next =
        staged && sameBytes(staged.bytes, bytes)
          ? staged.session
          : await services.openMcstructureSession!(new Uint8Array(bytes))
      let adopted = false
      let released = false
      try {
        const retainedPreview = await next.preview()
        if (isClosing() || !editGate.isCurrent(epoch)) {
          released = true
          await next.close()
          return
        }
        session = next
        adopted = true
        // Installing derived scene data is not an authored binary edit.
        resource.updateDerivedValue(current => ({ ...current, preview: retainedPreview }))
        unsubscribePreview = next.subscribePreview?.(
          preview => {
            if (isClosing() || session !== next || !editGate.isCurrent(epoch)) return
            void enqueue(async () => {
              const current = resource.snapshot().value
              if (!current || isClosing() || session !== next || !editGate.isCurrent(epoch)) return
              if ((preview.sceneGeneration ?? 0) < (current.preview.sceneGeneration ?? 0)) return
              // Geometry is derived state. Publishing it directly keeps the
              // content revision/history stable and avoids cloning/comparing the
              // entire source byte buffer and palette for every loaded batch.
              resource.updateDerivedValue(current => ({ ...current, preview }))
            }).catch(() => undefined)
          },
          error => {
            if (!isClosing() && session === next)
              resource.setError(error instanceof Error ? error.message : String(error))
          }
        )
      } catch (error) {
        if (adopted || released) throw error
        try {
          await next.close()
        } catch (cleanup) {
          throw new AggregateError(
            [error, cleanup],
            'Structure session installation and cleanup failed',
            { cause: cleanup }
          )
        }
        throw error
      }
    }
    function enqueue<T>(operation: () => Promise<T>): Promise<T> {
      if (isClosing()) return Promise.reject(closedFailure())
      pending++
      const result = editTail.then(operation)
      editTail = result.then(
        () => undefined,
        () => undefined
      )
      void result.then(
        () => {
          pending--
        },
        error => {
          pending--
          failures.add(error)
          resource.setError(error instanceof Error ? error.message : String(error))
        }
      )
      return result
    }
    // Unsaved block edits live in the Rust session. Publish its bytes as a
    // binary overlay so other views (jigsaw previews, builds) see them before
    // the file is saved, and withdraw the overlay when the edits are dropped.
    let overlayTimer: ReturnType<typeof setTimeout> | null = null
    let deferredOverlay = false
    let publishedOverlay: Uint8Array | null = null
    let overlayDirty = false
    const publishOverlay = async (dirty: boolean, bytes: Uint8Array) => {
      publishedOverlay = new Uint8Array(bytes)
      overlayDirty = dirty
      try {
        await services.publishBinaryOverlay?.(path, new Uint8Array(bytes), dirty)
      } catch {
        // Overlays only feed previews; the editor state stays authoritative.
      }
    }
    const publishSessionOverlay = async () => {
      if (isClosing() || !session) return
      const dirty = resource.snapshot().dirty
      if (!dirty) return withdrawOverlay()
      await publishOverlay(true, await session.write())
    }
    async function withdrawOverlay() {
      const bytes = resource.snapshot().bytes
      if (!overlayDirty || !bytes) return
      await publishOverlay(false, bytes)
    }
    const scheduleOverlay = () => {
      if (!services.publishBinaryOverlay || isClosing()) return
      if (renameReservations) {
        cancelOverlay()
        deferredOverlay = true
        return
      }
      if (overlayTimer) clearTimeout(overlayTimer)
      overlayTimer = setTimeout(() => {
        overlayTimer = null
        if (!isClosing()) void enqueue(publishSessionOverlay).catch(() => undefined)
      }, OVERLAY_DELAY_MS)
    }
    const cancelOverlay = () => {
      if (overlayTimer) clearTimeout(overlayTimer)
      overlayTimer = null
      deferredOverlay = false
    }
    const load = resource.load
    resource.load = bytes => {
      if (isClosing()) return Promise.reject(closedFailure())
      const epoch = editGate.bump()
      return enqueue(async () => {
        await closeSession()
        const loaded = await load(bytes)
        if (!loaded && sessionFailure) throw sessionFailure
        if (loaded && editGate.isCurrent(epoch)) await installSession(bytes, epoch)
        return loaded && !isClosing()
      })
    }
    const restoreDraft = resource.restoreDraft
    resource.restoreDraft = (bytes, baseline, disk) => {
      if (isClosing()) return Promise.reject(closedFailure())
      const epoch = editGate.bump()
      return enqueue(async () => {
        cancelOverlay()
        const restored = await restoreDraft(bytes, baseline, disk)
        if (restored && editGate.isCurrent(epoch)) {
          await installSession(bytes, epoch)
          await publishOverlay(true, bytes)
        }
        return restored && !isClosing() && editGate.isCurrent(epoch)
      })
    }
    const applyExternal = resource.applyExternal
    resource.applyExternal = bytes =>
      enqueue(async () => {
        const result = await applyExternal(bytes)
        const applied = resource.snapshot().bytes
        if (result === 'applied' && applied) await installSession(applied, editGate.generation)
        return result
      })
    const revert = resource.revert
    resource.revert = () => {
      if (isClosing()) return Promise.reject(closedFailure())
      if (renameReservations)
        return Promise.reject(
          new Error('Wait for the file rename to finish before reverting the Structure.')
        )
      const epoch = editGate.bump()
      return enqueue(async () => {
        cancelOverlay()
        await closeSession()
        const reverted = await revert()
        const bytes = resource.snapshot().bytes
        if (reverted && bytes && editGate.isCurrent(epoch)) await installSession(bytes, epoch)
        if (reverted) await withdrawOverlay()
        return reverted
      })
    }
    const resolveConflict = resource.resolveConflict
    resource.resolveConflict = (useExternal, expectedRevision) =>
      enqueue(async () => {
        const resolved = await resolveConflict(useExternal, expectedRevision)
        const bytes = resource.snapshot().bytes
        if (resolved && useExternal && bytes) await installSession(bytes, editGate.generation)
        return resolved
      })
    resource.applyEdits = edits => {
      const epoch = editGate.generation
      return enqueue(async () => {
        if (isReadonlyResourcePath(path)) return false
        if (!resource.snapshot().value && sessionFailure) throw sessionFailure
        if (!editGate.isCurrent(epoch) || !resource.snapshot().value) return false
        const preview = await requireSession().applyEdits(edits)
        if (!editGate.isCurrent(epoch)) return false
        const current = resource.snapshot().value!
        const committed = await commit({
          bytes: new Uint8Array(current.bytes),
          preview,
          contentRevision: current.contentRevision + 1
        })
        scheduleOverlay()
        return committed
      })
    }
    resource.readBlocks = (min, max, layer) =>
      enqueue(async () => {
        const read = requireSession().readBlocks
        if (!read) throw new Error('Structure attachment reads are not available.')
        return read(min, max, layer)
      })
    resource.resize = size => {
      const epoch = editGate.generation
      return enqueue(async () => {
        if (isReadonlyResourcePath(path)) return false
        if (!editGate.isCurrent(epoch) || !resource.snapshot().value) return false
        const preview = await requireSession().resize(size)
        if (!editGate.isCurrent(epoch)) return false
        const current = resource.snapshot().value!
        const committed = await commit({
          bytes: new Uint8Array(current.bytes),
          preview,
          contentRevision: current.contentRevision + 1
        })
        scheduleOverlay()
        return committed
      })
    }
    const undo = resource.undo
    resource.undo = () =>
      enqueue(async () => {
        if (isReadonlyResourcePath(path)) return false
        const retained = requireSession()
        const preview = await retained.undo()
        if (!preview) return false
        const undone = await undo()
        if (!undone) await retained.redo()
        else if (resource.snapshot().value)
          resource.updateDerivedValue(current => ({ ...current, preview }))
        scheduleOverlay()
        return undone
      })
    const redo = resource.redo
    resource.redo = () =>
      enqueue(async () => {
        if (isReadonlyResourcePath(path)) return false
        const retained = requireSession()
        const preview = await retained.redo()
        if (!preview) return false
        const redone = await redo()
        if (!redone) await retained.undo()
        else if (resource.snapshot().value)
          resource.updateDerivedValue(current => ({ ...current, preview }))
        scheduleOverlay()
        return redone
      })
    const save = resource.save
    resource.save = () => {
      if (renameReservations)
        return Promise.reject(
          new Error('Wait for the file rename to finish before saving the Structure.')
        )
      return enqueue(async () => {
        const saved = await save()
        const { bytes, value } = resource.snapshot()
        if (saved && bytes && value) value.bytes = new Uint8Array(bytes)
        if (saved && bytes) {
          // Saving publishes the file itself; the overlay is now the file.
          cancelOverlay()
          publishedOverlay = new Uint8Array(bytes)
          overlayDirty = false
        }
        return saved
      })
    }
    resource.prepareRename = (from, to) => {
      const touchesSource = (candidate: string) =>
        documentPathSuffix(path, candidate) !== null || documentPathSuffix(candidate, path) !== null
      if (!touchesSource(from) && !touchesSource(to)) return undefined
      if (isClosed()) return undefined
      if (isClosing())
        throw new Error('Wait for the Structure editor to finish closing before renaming its file.')
      if (pending)
        throw new Error(
          'Wait for the Structure editor to finish its operation before renaming its file.'
        )
      if (renameReservations)
        throw new Error('Wait for the file rename to finish before renaming the Structure again.')
      renameReservations++
      let finishRename!: () => void
      renameCompletion = new Promise<void>(resolve => {
        finishRename = resolve
      })
      if (overlayTimer) {
        cancelOverlay()
        deferredOverlay = true
      }
      let released = false
      return () => {
        if (released) return
        released = true
        renameReservations--
        renameCompletion = null
        finishRename()
        if (!renameReservations && deferredOverlay) {
          deferredOverlay = false
          scheduleOverlay()
        }
      }
    }
    resource.commit = (state, options) => enqueue(() => commit(state, options))
    const flush = resource.flush!
    resource.flush = async () => {
      let previous: Promise<unknown>
      do {
        previous = editTail
        await previous
        try {
          await flush()
        } catch (error) {
          failures.add(error)
        }
      } while (previous !== editTail)
      const errors = [...failures]
      failures.clear()
      if (errors.length === 1) throw errors[0]
      if (errors.length) throw new AggregateError(errors, 'Structure edits failed')
    }
    resource.discard = async () => {
      // Retained edits have not touched storage. Close releases their session;
      // reloading the file would add needless IO and may fail after deletion.
      await resource.flush!()
      return true
    }
    resource.hasPendingWork = () => pending > 0
    const close = resource.close!
    const subscribeExternal = () => {
      // A rename can finish while close waits for its path reservation. The
      // closed owner must not acquire another asset subscription at the new path.
      if (isClosing()) return undefined
      return services.subscribeBytes?.(path, bytes => {
        // Our own overlay comes back through the asset bus; it is not external.
        if (publishedOverlay && sameBytes(publishedOverlay, bytes)) return
        void resource.applyExternal(new Uint8Array(bytes)).catch(() => undefined)
      })
    }
    let unsubscribeExternal = subscribeExternal()
    resource.remapPath = (from, to) => {
      const suffix = documentPathSuffix(path, from)
      if (suffix === null) return
      unsubscribeExternal?.()
      path = `${to}${suffix}`
      unsubscribeExternal = subscribeExternal()
    }
    resource.close = () => {
      if (closeTail) return closeTail
      ownership = beginOwnershipClose(ownership)
      const errors: unknown[] = []
      try {
        unsubscribeExternal?.()
      } catch (error) {
        errors.push(error)
      }
      unsubscribeExternal = undefined
      const precedingRename = renameCompletion
      closeTail = (async () => {
        if (precedingRename) await precedingRename
        try {
          await resource.flush!()
        } catch (error) {
          errors.push(error)
        }
        editGate.bump()
        cancelOverlay()
        try {
          // Closing drops unsaved edits, so their overlay goes too.
          await withdrawOverlay()
        } catch (error) {
          errors.push(error)
        }
        try {
          await closeSession()
        } catch (error) {
          errors.push(error)
        }
        try {
          await releaseStagedSession()
        } catch (error) {
          errors.push(error)
        }
        try {
          await close()
        } catch (error) {
          errors.push(error)
        }
        ownership = finishOwnershipClose(ownership)
        editGate.dispose()
        if (errors.length === 1) throw errors[0]
        if (errors.length) throw new AggregateError(errors, 'Structure resource cleanup failed')
      })()
      return closeTail
    }
    resource.dispose = () => {
      void resource.close!().catch(error => {
        resource.setError(error instanceof Error ? error.message : String(error))
      })
    }
    const read = services.readExternalBytes ?? services.readBytes
    const hydrationEpoch = editGate.generation
    const hydrationRevision = resource.snapshot().revision
    let hydration: Promise<unknown> | undefined
    if (read)
      hydration = read(path)
        .then(bytes => {
          // Recovery and accepted edits supersede the initial disk read even when
          // that read finishes after their retained session has been installed.
          if (
            isClosing() ||
            !editGate.isCurrent(hydrationEpoch) ||
            resource.snapshot().revision !== hydrationRevision ||
            resource.snapshot().dirty
          )
            return
          return resource.load(bytes)
        })
        .catch(() => undefined)
    resource.ensureLoaded = async () => {
      await hydration
      return resource.snapshot().value !== null
    }
    return resource
  }) as EditorResourceHandle<StructureResource>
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
  if (!result.structure?.byteLength || !services.openMcstructureSession) return result.preview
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

/** Build a read-only structure-shaped resource from a jigsaw definition.
 * Geometry still comes from Rust's normal structure preview contract, so the
 * existing renderer, texture resolver, camera, and picking code are reused.
 */
export function acquireJigsawPreviewResource(
  path: string,
  resources: EditorResourceRegistry,
  services: EditorServices
): EditorResourceHandle<StructureResource> {
  const identity = structureResourceIdentity(path, 'jigsaw-preview', resources)
  return resources.acquire(identity, () => {
    if (!services.assembleJigsawPreview)
      throw new Error('Jigsaw preview assembly is not available.')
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
      path: () => path,
      services: {},
      publishBinaryOverlay: false,
      encodeOnCommit: false,
      decode: async () => {
        const signal = renderAbort?.signal
        // The language session assembles from its index: its jigsaw files,
        // unsaved buffers included, and the structure bytes it holds.
        const result = await services.assembleJigsawPreview!({
          sourcePath: path,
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
          path: string
          generation: number
          paths: readonly string[]
        }
      | undefined
    Object.defineProperty(resource, 'navigationPaths', {
      get() {
        const assembly = resource.value.value?.jigsaw
        if (
          !navigation ||
          navigation.assembly !== assembly ||
          navigation.path !== path ||
          navigation.generation !== pathGeneration
        ) {
          navigation = {
            assembly,
            path,
            generation: pathGeneration,
            paths: [
              ...new Set(
                [path, ...(assembly?.relatedPaths ?? [])].map(entry =>
                  resolvePath(normalizeDocumentPath(entry))
                )
              )
            ]
          }
        }
        return navigation.paths
      }
    })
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
    const unsubscribeProjectChanges = services.subscribeProjectChanges?.(changedPath => {
      if (!isJigsawPreviewDependency(changedPath, path)) return
      scheduleReload()
    })
    let renameReservations = 0
    let active = true
    resource.prepareRename = () => {
      if (hasPendingResourceWork(resource))
        throw new Error('Wait for the Structure editor to finish its edit before renaming files.')
      if (renameReservations)
        throw new Error('Wait for the file rename to finish before renaming more files.')
      renameReservations++
      let released = false
      return () => {
        if (released) return
        released = true
        renameReservations--
      }
    }
    resource.assertCanEditFiles = () => {
      if (!active) throw new Error('Structure editor is closed.')
      if (renameReservations)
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
      unsubscribeProjectChanges?.()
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
    resource.remapPath = (from, to) => {
      const suffix = documentPathSuffix(path, from)
      if (suffix !== null) path = `${to}${suffix}`
      pathGeneration++
      pathRemaps.push({ from, to })
      for (const listener of pathRemapListeners) listener(from, to)
      scheduleReload()
    }
    resource.jigsawOptions = () => ({ ...options })
    const unavailable = (what: string) => () =>
      Promise.reject(new Error(`${what} is not available in this editor.`))
    resource.jigsawFiles = {
      resolvePath,
      readText: target =>
        services.readText ? services.readText(resolvePath(target)) : unavailable('Reading files')(),
      parseJsonc: async source =>
        services.parseJsonc ? await services.parseJsonc(source) : JSON.parse(source),
      readOpenJson: async target => {
        const doc = resources
          .forPath(resolvePath(target))
          .find((entry): entry is DocumentResource<unknown> => entry.kind === 'document')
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
  }) as EditorResourceHandle<StructureResource>
}

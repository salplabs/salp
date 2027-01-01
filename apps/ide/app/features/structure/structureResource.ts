import type { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { cloneState, equalState, type StructureResourceState } from './structurePreviewState'
import { createJigsawPreview } from './jigsaw/jigsawPreview'
import {
  beginOwnershipClose,
  createGenerationGate,
  finishOwnershipClose,
  initialOwnership,
  ownershipAcceptsWork
} from '@salplabs/task-queue'
import { HostFailure } from '@salplabs/ide-runtime/protocol'
import type {
  JigsawGraph,
  JigsawPlacedConnector,
  JigsawPlacedPiece,
  McStructureEdit,
  McStructureSize,
  McStructureSession
} from '@salplabs/ide-runtime/protocol'
import { createProjectBinaryResource } from '~/workbench/resources/binaryResource'
import type { BinaryResource } from '~/workbench/resources/editorResources'
import type {
  EditorResourceRegistry,
  EditorResourceHandle
} from '~/workbench/resources/editorResourceStore'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'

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

export type JigsawPreviewOptions = { seed: number; maxDepth: number | null }

/** Coalesce a paint stroke into one overlay publication. */
const OVERLAY_DELAY_MS = 250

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
  subscribePathRemap?: (listener: (move: WorkspaceMove) => void) => () => void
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

export function acquireStructureResource(
  path: string,
  resources: EditorResourceRegistry
): EditorResourceHandle<StructureResource> {
  return resources.acquireAt('structure', path, (identity, file) => {
    const { services } = resources
    let session: McStructureSession | null = null
    let stagedSession: { bytes: Uint8Array; session: McStructureSession } | null = null
    let sessionFailure: unknown
    let unsubscribePreview: (() => void) | undefined
    const resource = createProjectBinaryResource<StructureResourceState>({
      identity,
      file,
      services,
      publishBinaryOverlay: false,
      encodeOnCommit: false,
      decode: async bytes => {
        sessionFailure = undefined
        try {
          await releaseStagedSession()
          const next = await services.openMcstructureSession(new Uint8Array(bytes))
          try {
            const preview = await next.preview()
            stagedSession = { bytes, session: next }
            return { bytes, preview, contentRevision: 0 }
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
    }) as StructureResource
    const currentPath = () => file.path
    let editTail: Promise<unknown> = Promise.resolve()
    const editGate = createGenerationGate()
    let ownership = initialOwnership()
    let renameCompletion: Promise<void> | null = null
    let closeTail: Promise<void> | null = null
    let pending = 0
    const failures = new Set<unknown>()
    const closedFailure = () =>
      new HostFailure({
        code: 'closed',
        message: 'Structure resource is closed',
        paths: [currentPath()],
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
    /** Takes over the session that the last load opened, unless that load was given up. */
    const installSession = async (epoch: number) => {
      const staged = stagedSession
      if (!staged || resource.snapshot().value?.bytes !== staged.bytes) return
      stagedSession = null
      const next = staged.session
      let adopted = false
      let released = false
      try {
        await closeSession()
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
    let overlayDirty = false
    const publishOverlay = async (dirty: boolean, bytes: Uint8Array) => {
      overlayDirty = dirty
      try {
        await services.publishBinaryOverlay(currentPath(), new Uint8Array(bytes), dirty)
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
      if (isClosing()) return
      if (renameCompletion) {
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
    function keepSavedBytes(): void {
      const { bytes, value } = resource.snapshot()
      if (bytes && value) value.bytes = new Uint8Array(bytes)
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
        if (loaded && editGate.isCurrent(epoch)) await installSession(epoch)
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
          await installSession(epoch)
          await publishOverlay(true, bytes)
        }
        return restored && !isClosing() && editGate.isCurrent(epoch)
      })
    }
    const applyExternal = resource.applyExternal
    resource.applyExternal = bytes =>
      enqueue(async () => {
        const wasDirty = resource.snapshot().dirty
        const result = await applyExternal(bytes)
        await installSession(editGate.generation)
        // The file holds these edits now.
        if (wasDirty && !resource.snapshot().dirty) {
          keepSavedBytes()
          await withdrawOverlay()
        }
        return result
      })
    const revert = resource.revert
    resource.revert = () => {
      if (isClosing()) return Promise.reject(closedFailure())
      if (renameCompletion)
        return Promise.reject(
          new Error('Wait for the file rename to finish before reverting the Structure.')
        )
      const epoch = editGate.bump()
      return enqueue(async () => {
        cancelOverlay()
        await closeSession()
        const reverted = await revert()
        if (reverted && editGate.isCurrent(epoch)) await installSession(epoch)
        if (reverted) await withdrawOverlay()
        return reverted
      })
    }
    const resolveConflict = resource.resolveConflict
    resource.resolveConflict = (useExternal, expectedRevision) =>
      enqueue(async () => {
        const resolved = await resolveConflict(useExternal, expectedRevision)
        if (resolved) await installSession(editGate.generation)
        return resolved
      })
    function edit(change: McStructureEdit[] | McStructureSize) {
      const epoch = editGate.generation
      return enqueue(async () => {
        if (file.readonly) return false
        if (!resource.snapshot().value) {
          if (Array.isArray(change) && sessionFailure) throw sessionFailure
          return false
        }
        if (!editGate.isCurrent(epoch)) return false
        const retained = requireSession()
        const preview = await (Array.isArray(change)
          ? retained.applyEdits(change)
          : retained.resize(change))
        if (!editGate.isCurrent(epoch)) return false
        const current = resource.snapshot().value!
        const committed = await commit({
          bytes: current.bytes,
          preview,
          contentRevision: current.contentRevision + 1
        })
        scheduleOverlay()
        return committed
      })
    }
    resource.applyEdits = edit
    resource.resize = edit
    resource.readBlocks = (min, max, layer) =>
      enqueue(async () => {
        const read = requireSession().readBlocks
        if (!read) throw new Error('Structure attachment reads are not available.')
        return read(min, max, layer)
      })
    const history = { undo: resource.undo, redo: resource.redo }
    function replay(direction: 'undo' | 'redo') {
      return enqueue(async () => {
        if (file.readonly) return false
        const retained = requireSession()
        const preview = await retained[direction]()
        if (!preview) return false
        const accepted = await history[direction]()
        if (!accepted) await retained[direction === 'undo' ? 'redo' : 'undo']()
        else if (resource.snapshot().value)
          resource.updateDerivedValue(current => ({ ...current, preview }))
        scheduleOverlay()
        return accepted
      })
    }
    resource.undo = () => replay('undo')
    resource.redo = () => replay('redo')
    const save = resource.save
    resource.save = () => {
      if (renameCompletion)
        return Promise.reject(
          new Error('Wait for the file rename to finish before saving the Structure.')
        )
      return enqueue(async () => {
        const saved = await save()
        if (saved) {
          keepSavedBytes()
          // Saving publishes the file itself; the overlay is now the file.
          cancelOverlay()
          overlayDirty = false
        }
        return saved
      })
    }
    resource.prepareRename = (from, to) => {
      const path = currentPath()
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
      if (renameCompletion)
        throw new Error('Wait for the file rename to finish before renaming the Structure again.')
      const { promise, resolve } = Promise.withResolvers<void>()
      renameCompletion = promise
      if (overlayTimer) {
        cancelOverlay()
        deferredOverlay = true
      }
      return () => {
        if (renameCompletion !== promise) return
        renameCompletion = null
        resolve()
        if (deferredOverlay) {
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
    resource.close = () => {
      if (closeTail) return closeTail
      ownership = beginOwnershipClose(ownership)
      const errors: unknown[] = []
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
    const hydrationEpoch = editGate.generation
    const hydrationRevision = resource.snapshot().revision
    const hydration = services
      .readExternalBytes(path)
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

/** Build a read-only structure-shaped resource from a jigsaw definition.
 * Geometry still comes from Rust's normal structure preview contract, so the
 * existing renderer, texture resolver, camera, and picking code are reused.
 */
export function acquireJigsawPreviewResource(
  path: string,
  resources: EditorResourceRegistry
): EditorResourceHandle<StructureResource> {
  return resources.acquireAt('jigsaw-preview', path, (identity, file) =>
    createJigsawPreview(identity, file, resources)
  )
}

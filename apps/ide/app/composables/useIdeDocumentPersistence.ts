import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import {
  Accessor,
  createEffect,
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  untrack
} from '@solidjs/signals'
import { useToast } from '~/composables/useToast'
import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'
import { isOperationRetired } from '@salplabs/ide-core/workspace'

import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import type { useIdeDocuments } from './useIdeDocuments'
import type { useProjectWorkspace } from './useProjectWorkspace'
import type { AssetChange } from '@salplabs/asset-source'
import { dispatchWorkspaceMutations } from '~/utils/workspaceEvents'
import { ReportedSaveError } from '~/utils/reportSave'
import { ensureProjectParentDirectories, writeProjectAssetBytes } from '~/utils/projectAssetWriter'
import { createLatestValueQueue, type LatestValueQueue } from '@salplabs/task-queue'
import {
  captureProjectOperation,
  type ProjectOperation,
  type CaptureFileChangeNotifications
} from '~/utils/projectOperation'

type IdeDocuments = ReturnType<typeof useIdeDocuments>
type ProjectWorkspace = ReturnType<typeof useProjectWorkspace>

type IdeEditorPersistenceHandle = {
  closeFile?: (id: string) => void | Promise<void>
  flushTab?: (tabId: string) => void | Promise<void>
  /** Includes secondary resources such as a Flow layout sidecar. */
  isTabDirty?: (tabId: string) => boolean
  /**
   * True when closing this tab would discard dirty state nothing else holds.
   * Shared multi-tab dirtiness must not prompt or revert sibling views.
   */
  hasExclusiveDirtyResources?: (tabId: string) => boolean
  dirtyCloseFiles?: (tabIds: readonly string[]) => string[]
  saveTabs?: (tabIds: readonly string[]) => Promise<boolean>
  discardTabs?: (tabIds: readonly string[]) => Promise<boolean>
  saveTab?: (tabId: string) => Promise<boolean>
  discardTab?: (tabId: string) => Promise<boolean>
  formatForSave?: (path: string) => Promise<boolean>
}

export type IdeDocumentPersistenceOptions = {
  writeFile(path: string, operation: () => Promise<void>): Promise<void>
  workspace: Pick<ProjectWorkspace, 'project' | 'currentProject' | 'subscribeProjectChange'>
  documents: IdeDocuments
  editor: Accessor<IdeEditorPersistenceHandle | null>
  notifyWorkspaceFileChange: (
    path: string,
    source: string | null,
    options?: { emitAssetChange?: boolean; revision?: number }
  ) => Promise<void>
  captureFileChangeNotifications?: CaptureFileChangeNotifications
  emitAssetChange: (change: Omit<AssetChange, 'revision'>) => void
  scheduleWatchBuild: (path?: string) => void
  sourceChanged?: () => void
  refreshGitStatus?: (options?: { fresh?: boolean }) => Promise<unknown>
  markProjectIndexDirty: () => void
  refreshProjectContext: (source?: string) => Promise<void>
  /** Persist the closed workspace before acknowledging Save/Discard completion. */
  afterCloseDecision?: () => Promise<void>
}

/** Owns save, overlay, dirty-close, and discard behavior for editor resources. */
export function useIdeDocumentPersistence(options: IdeDocumentPersistenceOptions) {
  const toast = useToast()
  const closeConfirmOpen = createSignal(false)
  const closeConfirmPayload = createSignal<{ id: string; path: string } | null>(null)
  const closeConfirmBusy = createSignal(false)
  let closeProcessing: symbol | null = null
  let persistingBatch: CloseRequest[] | null = null
  type CloseRequest = { id: string; path: string; dirty: boolean }
  let closeQueue: CloseRequest[][] = []
  let acceptedCloseFiles: string[] = []
  const closeConfirmFiles = createSignal<string[]>([])
  const closeConfirmCount = createMemo(() => closeConfirmFiles[0]().length)
  let closeBatch: CloseRequest[] | null = null
  let closeGeneration = 0
  type OpenProject = NonNullable<ReturnType<ProjectWorkspace['project']>>
  type OverlayScope = {
    projectId: string
    session: OpenProject['session']
    generation: number
    operation: ProjectOperation
    notify: IdeDocumentPersistenceOptions['notifyWorkspaceFileChange']
    notifyOverlay: (path: string, source: DraftSource) => Promise<void>
  }
  type PendingOverlay = { path: string; source: DraftSource; dirty?: boolean }
  type PendingImageOverlay = { path: string; bytes: Uint8Array; dirty: boolean }
  type QueuedOverlay = PendingOverlay & { scope: OverlayScope }
  type QueuedImageOverlay = PendingImageOverlay & { scope: OverlayScope }
  const overlayQueues = new Map<string, LatestValueQueue<QueuedOverlay>>()
  const imageOverlayQueues = new Map<string, LatestValueQueue<QueuedImageOverlay>>()
  // Language indexing can take seconds on large files; editors wait for the
  // session overlay only, and notifications coalesce to the newest source.
  const notifyQueues = new Map<string, LatestValueQueue<QueuedOverlay>>()
  const sessionMutationTails = new Map<OpenProject['session'], Promise<void>>()
  let overlayGeneration = 0

  function describePersistenceError(error: unknown): string {
    if (error instanceof Error) return error.message
    if (typeof error === 'string') return error
    if (error instanceof Map) {
      const entries = [...error.entries()].map(
        ([key, value]) => `${String(key)}: ${describePersistenceError(value)}`
      )
      return entries.length > 0
        ? entries.join('; ')
        : 'The workspace session returned an empty error map.'
    }
    if (error && typeof error === 'object') {
      const message = (error as { message?: unknown }).message
      if (typeof message === 'string' && message.length > 0) return message
      try {
        const serialized = JSON.stringify(error)
        if (serialized && serialized !== '{}') return serialized
      } catch {
        // Fall through to a stable user-facing message for non-serializable errors.
      }
    }
    return 'The workspace session returned an unknown error.'
  }

  function isStaleSessionError(error: unknown): boolean {
    const { code } = hostErrorFromUnknown(error)
    return code === 'closed' || code === 'cancelled'
  }

  function serializeSessionMutation(
    session: OpenProject['session'],
    operation: () => Promise<void>
  ): Promise<void> {
    const previous = sessionMutationTails.get(session) ?? Promise.resolve()
    const next = previous.then(operation, operation)
    sessionMutationTails.set(session, next)
    // Keep the tail observable to the next operation without producing an
    // unhandled rejection when the caller reports the original failure.
    void next
      .finally(() => {
        if (sessionMutationTails.get(session) === next) sessionMutationTails.delete(session)
      })
      .catch(() => undefined)
    return next
  }

  function disposeOverlayQueues(): void {
    for (const queue of overlayQueues.values()) queue.dispose()
    for (const queue of imageOverlayQueues.values()) queue.dispose()
    for (const queue of notifyQueues.values()) queue.dispose()
    overlayQueues.clear()
    notifyQueues.clear()
    imageOverlayQueues.clear()
    overlayGeneration++
  }

  function currentOverlayScope(): OverlayScope | null {
    const operation = captureProjectOperation(options.workspace.currentProject, options.documents)
    if (!operation?.isCurrent()) return null
    const notify = options.captureFileChangeNotifications?.()
    return {
      projectId: operation.project.id,
      session: operation.project.session,
      generation: overlayGeneration,
      operation,
      notify: notify ?? options.notifyWorkspaceFileChange,
      notifyOverlay: notify
        ? (path, source) => notify(path, source, { overlay: true })
        : (path, source) => options.notifyWorkspaceFileChange(path, source.toString())
    }
  }

  function isCurrentOverlayScope(scope: OverlayScope): boolean {
    return overlayGeneration === scope.generation && scope.operation.isCurrent()
  }

  // Canonical selection/activation events invalidate queues before the command
  // returns. Reactive rendering is free to settle afterward.
  const retireQueues = () => {
    disposeOverlayQueues()
    closeGeneration++
    closeProcessing = null
    persistingBatch = null
    closeConfirmBusy[1](false)
    closeConfirmOpen[1](() => false)
    closeConfirmPayload[1](() => null)
    acceptedCloseFiles = []
    closeConfirmFiles[1]([])
    closeBatch = null
    closeQueue = []
  }
  const stopProject = options.workspace.subscribeProjectChange?.(retireQueues)
  const stopActivation = options.documents.subscribeActivation?.(retireQueues)
  // Narrow test/extension ports may only expose their reactive identities.
  if (!stopProject || !stopActivation)
    createEffect(
      () =>
        (() =>
          [
            !stopProject && options.workspace.project(),
            !stopActivation && options.documents.activationRevision()
          ] as const)(),
      (_nativeNext, _nativePrevious) => {
        untrack(retireQueues)
      },
      { defer: true }
    )
  onCleanup(() => {
    stopProject?.()
    stopActivation?.()
  })
  if (getOwner()) onCleanup(disposeOverlayQueues)

  type TextSave = {
    path: string
    content: string
    /** A change to a closed file must still find it closed and with this text on disk. */
    closedSource?: string
  }
  async function persistTextFile(
    opened: OpenProject,
    { path, content, closedSource }: TextSave
  ): Promise<boolean> {
    const scope = currentOverlayScope()
    if (!scope || scope.projectId !== opened.id || scope.session !== opened.session) return false
    const document = options.documents.getResource(path)
    if (document?.snapshot().sourceConflict)
      throw new Error('Resolve the external file conflict before saving.')
    const revision = document?.snapshot().revision
    const isSavedRevision = () =>
      isCurrentOverlayScope(scope) &&
      options.documents.getResource(path) === document &&
      !document?.snapshot().sourceConflict &&
      document?.snapshot().revision === revision &&
      (!document || document.snapshot().source === content)

    await options.writeFile(path, async () => {
      scope.operation.assertCurrent()
      if (document?.snapshot().sourceConflict)
        throw new Error('Resolve the external file conflict before saving.')
      // Detect unobserved disk edits before writing. Not compare-and-swap —
      // another writer can still race between this read and writeText.
      if (document && typeof document.observedDisk === 'function') {
        try {
          const diskSource = await scope.operation.fs.readText(path)
          if (document.detectDiskConflict(diskSource)) {
            throw new Error('Resolve the external file conflict before saving.')
          }
        } catch (error) {
          const missing =
            typeof error === 'object' &&
            error !== null &&
            (('name' in error && error.name === 'NotFoundError') ||
              ('code' in error && (error.code === 'not-found' || error.code === 'ENOENT')))
          // Only a confirmed missing file with no prior disk source is a first save.
          if (!missing || document.observedDisk() !== null) throw error
        }
      }
      // A first save may target a folder that does not exist yet.
      await ensureProjectParentDirectories(scope.operation.fs, path)
      if (
        closedSource !== undefined &&
        (document ||
          (await scope.operation.fs.readText(path)) !== closedSource ||
          options.documents.getResource(path))
      )
        throw new Error(`${path} changed before it could be saved. Try again.`)
      await scope.operation.fs.writeText(path, content)
      if (
        document &&
        isCurrentOverlayScope(scope) &&
        options.documents.getResource(path) === document
      )
        document.observeWrite(content)
    })
    if (!isCurrentOverlayScope(scope)) return false
    await serializeSessionMutation(opened.session, async () => {
      if (!isCurrentOverlayScope(scope)) return
      // Re-read after queued overlays finish, so a save cannot replace a newer edit.
      const current = options.documents.getResource(path)
      const overlay = current && !isSavedRevision()
      await dispatchWorkspaceMutations(
        {
          session: opened.session,
          fs: scope.operation.fs,
          isCurrent: () => isCurrentOverlayScope(scope),
          notifyLsp: async (changedPath, source, revision) => {
            if (!isCurrentOverlayScope(scope)) return
            if (overlay) await scope.notify(changedPath, source)
            else await scope.notify(changedPath, source, { revision })
          },
          scheduleWatch: () => {
            if (isCurrentOverlayScope(scope)) options.scheduleWatchBuild(path)
          }
        },
        [
          overlay
            ? { kind: 'change', path, content: current.snapshot().source }
            : { kind: 'save', path, content }
        ]
      )
    })
    if (!isSavedRevision()) return false
    document?.markClean()
    return !document?.snapshot().dirty
  }

  function onImageOverlay(payload: PendingImageOverlay) {
    options.sourceChanged?.()
    const scope = currentOverlayScope()
    if (!scope) return
    const key = payload.path.replaceAll('\\', '/').replace(/^\.\//, '')
    scope.operation.sources.setDocument(key, payload.bytes, payload.dirty)
    const queue =
      imageOverlayQueues.get(key) ??
      createLatestValueQueue<QueuedImageOverlay>(async next => {
        if (!isCurrentOverlayScope(next.scope)) return
        await serializeSessionMutation(next.scope.session, async () => {
          if (!isCurrentOverlayScope(next.scope)) return
          await next.scope.session.applyChanges([
            next.dirty
              ? { path: next.path, kind: 'binary-overlay', bytes: Array.from(next.bytes) }
              : { path: next.path, kind: 'upsert' }
          ])
        })
        if (!isCurrentOverlayScope(next.scope)) return
        options.emitAssetChange({
          path: next.path,
          // Structure sessions publish overlays too; only images are textures.
          kind: /\.mcstructure$/i.test(next.path) ? 'unknown' : 'texture',
          content: new Uint8Array(next.bytes)
        })
        if (next.dirty) {
          const tab = options.documents.groupStore
            .listTabs()
            .find(entry => entry.kind === 'image' && sameDocumentPath(entry.path, next.path))
          if (tab?.preview) options.documents.pinTab(tab.id)
        }
      })
    imageOverlayQueues.set(key, queue)
    const submitted = queue.push({ ...payload, bytes: new Uint8Array(payload.bytes), scope })
    void submitted
      .then(() => {
        if (queue.idle && imageOverlayQueues.get(key) === queue) {
          queue.dispose()
          imageOverlayQueues.delete(key)
        }
      })
      .catch(error => {
        if (!isCurrentOverlayScope(scope) || isStaleSessionError(error)) return
        toast.add({
          title: /\.mcstructure$/i.test(key)
            ? 'Could not update structure preview'
            : 'Could not update texture',
          description: describePersistenceError(error),
          color: 'error'
        })
        queue.dispose()
        if (imageOverlayQueues.get(key) === queue) imageOverlayQueues.delete(key)
      })
    return submitted
  }

  function refuseSave(): false {
    toast.add({ title: 'Save failed', description: 'No project is open.', color: 'error' })
    return false
  }

  async function onSaveImage(payload: { path: string; bytes: Uint8Array }): Promise<boolean> {
    const opened = options.workspace.currentProject()
    const scope = currentOverlayScope()
    if (!opened || !scope) return refuseSave()
    type SaveState = { revision: number; conflict?: boolean; sourceConflict?: boolean }
    // Binary transactions stage synchronously before their native publication.
    // Persistence must compare accepted revisions, just as the text save path does.
    const stateOf = (
      resource: ReturnType<typeof options.documents.resources.forPath>[number]
    ): SaveState => {
      const canonical = resource as typeof resource & {
        snapshot?: () => SaveState
        conflict?: { value: boolean }
        sourceConflict?: { value: boolean }
      }
      const state = canonical.snapshot?.()
      return {
        revision: state?.revision ?? resource.revision.value,
        conflict: state?.conflict ?? canonical.conflict?.value,
        sourceConflict: state?.sourceConflict ?? canonical.sourceConflict?.value
      }
    }
    // A collection answers for its members: marking it clean would drop the
    // unsaved state of files this save did not write.
    const snapshots = options.documents.resources
      .forPath(payload.path)
      .filter(resource => resource.kind !== 'collection')
      .map(resource => ({ resource, revision: stateOf(resource).revision }))
    const hasConflict = () =>
      snapshots.some(({ resource }) => {
        const state = stateOf(resource)
        return state.conflict || state.sourceConflict
      })
    const isCurrent = () =>
      !hasConflict() &&
      isCurrentOverlayScope(scope) &&
      snapshots.every(
        ({ resource, revision }) =>
          options.documents.resources.forPath(payload.path).includes(resource) &&
          stateOf(resource).revision === revision
      )
    try {
      if (hasConflict()) throw new Error('Resolve the external file conflict before saving.')
      await options.writeFile(payload.path, () =>
        writeProjectAssetBytes({
          sources: scope.operation.sources,
          fs: scope.operation.fs,
          isCurrent,
          session: opened.session,
          path: payload.path,
          bytes: payload.bytes,
          kind: 'texture',
          notifyWorkspaceFileChange: scope.notify,
          emitAssetChange: options.emitAssetChange,
          scheduleWatchBuild: options.scheduleWatchBuild,
          markProjectIndexDirty: options.markProjectIndexDirty,
          refreshGitStatus: options.refreshGitStatus
        })
      )
      if (!isCurrent()) return false
      await serializeSessionMutation(opened.session, async () => {
        if (isCurrent()) await opened.session.applyChanges([{ path: payload.path, kind: 'upsert' }])
      })
      if (!isCurrent()) return false
      scope.operation.sources.markClean(payload.path)
      for (const { resource } of snapshots) {
        if ('markClean' in resource && typeof resource.markClean === 'function')
          resource.markClean()
      }
      return true
    } catch (error) {
      if (!isCurrentOverlayScope(scope)) {
        if (!isOperationRetired(error)) console.error('[salp] Retired project save failed', error)
        return false
      }
      toast.add({
        title: 'Save failed',
        description: describePersistenceError(error),
        color: 'error'
      })
      return false
    }
  }

  async function onSave(payload: TextSave): Promise<boolean> {
    const opened = options.workspace.currentProject()
    const scope = currentOverlayScope()
    if (!opened || !scope) return refuseSave()
    const file = options.documents.getByPath(payload.path)
    if (file) options.documents.setSaving(file.id, true)
    try {
      const saved = await persistTextFile(opened, payload)
      // After the write, and fresh: a read already in flight predates it. Editors'
      // change gutters switch a newly changed file's base to the index from this.
      if (saved) void options.refreshGitStatus?.({ fresh: true })
      // Reading/flushing this resource here would wait for the save that owns
      // this callback. Refresh from the persisted snapshot instead.
      if (!isCurrentOverlayScope(scope)) return false
      if (saved && payload.path === 'config.json')
        await options.refreshProjectContext(payload.content)
      if (!isCurrentOverlayScope(scope)) return false
      if (saved) options.markProjectIndexDirty()
      return saved
    } catch (error) {
      if (!isCurrentOverlayScope(scope)) {
        if (!isOperationRetired(error)) console.error('[salp] Retired project save failed', error)
        return false
      }
      toast.add({
        title: 'Save failed',
        description: describePersistenceError(error),
        color: 'error',
        icon: 'i-lucide-alert-triangle'
      })
      return false
    } finally {
      if (file && isCurrentOverlayScope(scope)) options.documents.setSaving(file.id, false)
    }
  }

  async function closeEditorFile(tabId: string) {
    const editor = options.editor()
    if (editor?.closeFile) await editor.closeFile(tabId)
    else options.documents.closeTab(tabId)
  }

  async function closeEditorFiles(
    payloads: readonly CloseRequest[],
    isCurrent: () => boolean
  ): Promise<void> {
    // A whole-group close releases views without editing its saved membership.
    const endClose = options.documents.tabGroups?.beginClose(payloads.map(payload => payload.id))
    try {
      const pending = [...payloads]
      while (pending.length) {
        if (!isCurrent()) return
        // Keep each pane's active editor mounted until its other closing tabs
        // are gone, so disposal never activates another member of this batch.
        const activeIds = new Set(
          options.documents.groupStore.listGroups?.().map(group => group.activeTabId) ?? []
        )
        const inactive = pending.findIndex(payload => !activeIds.has(payload.id))
        const [payload] = pending.splice(inactive < 0 ? 0 : inactive, 1)
        await closeEditorFile(payload!.id)
      }
    } finally {
      endClose?.()
    }
  }

  function dirtyFiles(payloads: readonly CloseRequest[], includeRequestHint = true): string[] {
    const ids = payloads.map(payload => payload.id)
    const editor = options.editor()
    if (editor?.dirtyCloseFiles) return editor.dirtyCloseFiles(ids)
    if (options.documents.tabHost?.dirtyCloseFiles)
      return options.documents.tabHost.dirtyCloseFiles(ids)
    const paths = new Set<string>()
    for (const payload of payloads) {
      const dirty =
        options.documents.getResource(payload.path)?.snapshot().dirty ||
        editor?.isTabDirty?.(payload.id) ||
        (includeRequestHint && payload.dirty)
      if (dirty && editor?.hasExclusiveDirtyResources?.(payload.id) !== false)
        paths.add(payload.path)
    }
    return [...paths]
  }

  async function processCloseQueue() {
    if (persistingBatch !== null || closeBatch !== null || closeProcessing !== null) return
    const reservation = Symbol('close-batch')
    closeProcessing = reservation
    const generation = closeGeneration
    try {
      while (closeQueue.length > 0 && generation === closeGeneration) {
        const payloads = closeQueue
          .shift()!
          .filter(payload => Boolean(options.documents.groupStore.getTab(payload.id)))
        if (!payloads.length) continue
        // Flush the complete close set before counting: one visual view can
        // publish into another member's canonical document or sidecar.
        for (const payload of payloads) {
          const flush = options.editor()?.flushTab
          if (flush) await flush(payload.id)
          if (generation !== closeGeneration) return
        }
        const files = dirtyFiles(payloads)
        if (files.length) {
          closeBatch = payloads
          acceptedCloseFiles = files
          closeConfirmFiles[1](files)
          const first = payloads.find(payload => files.includes(payload.path)) ?? payloads[0]!
          closeConfirmPayload[1](() => ({ id: first.id, path: first.path }))
          closeConfirmOpen[1](() => true)
          return
        }
        await closeEditorFiles(payloads, () => generation === closeGeneration)
      }
    } catch (error) {
      if (generation === closeGeneration)
        toast.add({
          title: 'Could not close files',
          description: describePersistenceError(error),
          color: 'error'
        })
    } finally {
      if (closeProcessing === reservation) {
        closeProcessing = null
        if (closeQueue.length && !closeBatch) void processCloseQueue()
      }
    }
  }

  function enqueueClose(payloads: CloseRequest[]) {
    const unique = [...new Map(payloads.map(payload => [payload.id, payload])).values()]
    if (unique.length) closeQueue.push(unique)
    void processCloseQueue()
  }

  function onRequestClose(payload: CloseRequest) {
    enqueueClose([payload])
  }

  function onRequestCloseMany(payloads: CloseRequest[]) {
    enqueueClose(payloads)
  }

  function cancelCloseConfirm() {
    if (persistingBatch !== null) return
    closeGeneration++
    closeProcessing = null
    persistingBatch = null
    closeConfirmBusy[1](false)
    closeConfirmOpen[1](() => false)
    closeConfirmPayload[1](() => null)
    acceptedCloseFiles = []
    closeConfirmFiles[1]([])
    closeBatch = null
    closeQueue = []
  }

  async function flushOverlays() {
    const scope = currentOverlayScope()
    if (!scope) return
    await Promise.all(
      [...overlayQueues.values(), ...imageOverlayQueues.values()].map(queue => queue.flush())
    )
    await Promise.all([...notifyQueues.values()].map(queue => queue.flush()))
    if (!isCurrentOverlayScope(scope)) throw new Error('Workspace operation is stale')
    await sessionMutationTails.get(scope.session)
  }

  async function confirmResourceClose(operation: 'save' | 'discard') {
    if (persistingBatch !== null) return
    const payloads = closeBatch
    const scope = currentOverlayScope()
    const editor = options.editor()
    const persistBatch = operation === 'save' ? editor?.saveTabs : editor?.discardTabs
    const persistTab = operation === 'save' ? editor?.saveTab : editor?.discardTab
    if (
      !payloads ||
      (options.workspace.currentProject() && !scope) ||
      (!persistBatch && !persistTab)
    )
      return
    // Loose files own a document activation too, even without a project session.
    const controller = options.documents.controller
    const activation = controller.captureOperation(
      () => options.documents.controller === controller
    )
    if (!activation.isCurrent()) return
    const generation = closeGeneration
    const isCurrent = () =>
      generation === closeGeneration &&
      activation.isCurrent() &&
      (!scope || isCurrentOverlayScope(scope)) &&
      options.editor() === editor &&
      closeBatch === payloads
    persistingBatch = payloads
    closeConfirmBusy[1](true)
    try {
      for (const member of payloads) {
        await editor?.flushTab?.(member.id)
        if (!isCurrent()) return
      }
      if (operation === 'save') {
        // Route the dialog through the same format-on-save policy as File > Save.
        // Request hints can be stale after flushing, so ask the live dirty set.
        for (const path of dirtyFiles(payloads, false)) {
          await editor?.formatForSave?.(path)
          if (!isCurrent()) return
        }
      }
      let handled = true
      if (persistBatch) handled = await persistBatch(payloads.map(member => member.id))
      else
        for (const member of payloads) {
          if (!isCurrent()) return
          const result = await persistTab!(member.id)
          if (
            !result &&
            (operation !== 'save' ||
              (editor?.hasExclusiveDirtyResources?.(member.id) ??
                editor?.isTabDirty?.(member.id)) !== false)
          )
            handled = false
        }
      if (!isCurrent() || !handled) return
      await flushOverlays()
      if (!isCurrent()) return
      if (operation === 'save' && dirtyFiles(payloads, false).length) return
      // Complete every save/discard before releasing even the clean members.
      // Cancel and failed persistence therefore leave the original group intact.
      await closeEditorFiles(payloads, isCurrent)
      if (!isCurrent()) return
      await options.afterCloseDecision?.()
      if (!isCurrent()) return
      closeConfirmOpen[1](() => false)
      closeConfirmPayload[1](() => null)
      acceptedCloseFiles = []
      closeConfirmFiles[1]([])
      closeBatch = null
    } catch (error) {
      if (!isCurrent() || error instanceof ReportedSaveError) return
      toast.add({
        title: operation === 'save' ? 'Save failed' : 'Could not discard changes',
        description: describePersistenceError(error),
        color: 'error'
      })
    } finally {
      if (isCurrent()) {
        const remaining = dirtyFiles(payloads, false)
        if (remaining.length) {
          acceptedCloseFiles = remaining
          closeConfirmFiles[1](remaining)
        }
      }
      if (persistingBatch === payloads) {
        persistingBatch = null
        closeConfirmBusy[1](false)
        void processCloseQueue()
      }
    }
  }

  const saveAndCloseConfirm = () => confirmResourceClose('save')
  const discardAndCloseConfirm = () => confirmResourceClose('discard')

  function reportOverlayError(scope: OverlayScope, error: unknown): boolean {
    // HMR, project switches, and editor disposal can finish a queued
    // overlay after its session has gone away. That is not a failed user
    // save and should not leave a stale toast over the next document.
    if (!isCurrentOverlayScope(scope) || isStaleSessionError(error)) return false
    toast.add({
      title: 'Could not apply editor overlay',
      description: describePersistenceError(error),
      color: 'error'
    })
    return true
  }

  function notifyOverlay(key: string, overlay: QueuedOverlay) {
    const queue =
      notifyQueues.get(key) ??
      createLatestValueQueue<QueuedOverlay>(async next => {
        if (isCurrentOverlayScope(next.scope))
          await next.scope.notifyOverlay(next.path, next.source)
      })
    notifyQueues.set(key, queue)
    void queue
      .push(overlay)
      .then(() => {
        if (queue.idle && notifyQueues.get(key) === queue) {
          queue.dispose()
          notifyQueues.delete(key)
        }
      })
      .catch(error => {
        reportOverlayError(overlay.scope, error)
        queue.dispose()
        if (notifyQueues.get(key) === queue) notifyQueues.delete(key)
      })
  }

  function onOverlay(payload: PendingOverlay) {
    options.sourceChanged?.()
    const scope = currentOverlayScope()
    if (!scope) return
    const key = payload.path.replaceAll('\\', '/').replace(/^\.\//, '')
    const queue =
      overlayQueues.get(key) ??
      createLatestValueQueue<QueuedOverlay>(async next => {
        if (!isCurrentOverlayScope(next.scope)) return
        await serializeSessionMutation(next.scope.session, async () => {
          if (!isCurrentOverlayScope(next.scope)) return
          await next.scope.session.applyChanges([
            next.dirty === false
              ? { path: next.path, kind: 'upsert' as const }
              : { path: next.path, kind: 'overlay' as const, source: next.source }
          ])
        })
        if (isCurrentOverlayScope(next.scope)) notifyOverlay(key, next)
      })
    overlayQueues.set(key, queue)
    const submitted = queue.push({ ...payload, scope })
    void submitted
      .then(() => {
        if (queue.idle && overlayQueues.get(key) === queue) {
          queue.dispose()
          overlayQueues.delete(key)
        }
      })
      .catch(error => {
        if (!reportOverlayError(scope, error)) return
        queue.dispose()
        if (overlayQueues.get(key) === queue) overlayQueues.delete(key)
      })
    return submitted
  }

  return {
    /** Accepted dialog ticket; native fields above are presentation projections. */
    currentCloseRequest: () =>
      closeBatch
        ? {
            token: closeBatch,
            busy: persistingBatch !== null,
            files: acceptedCloseFiles,
            count: acceptedCloseFiles.length
          }
        : null,
    flushOverlays,
    closeConfirmOpen,
    closeConfirmPayload,
    closeConfirmBusy,
    closeConfirmFiles,
    closeConfirmCount,
    onImageOverlay,
    onSaveImage,
    onSave,
    onRequestClose,
    onRequestCloseMany,
    cancelCloseConfirm,
    saveAndCloseConfirm,
    discardAndCloseConfirm,
    onOverlay
  }
}

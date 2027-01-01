import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  deep,
  getOwner,
  onCleanup,
  onSettled,
  untrack,
  type Accessor
} from '@solidjs/signals'
import { STARTUP_MARKS, markStartup } from '~/utils/startupMarks'
import { whenSettled } from '~/runtime/settled'

import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { IdeDocuments } from './useIdeDocuments'
import type {
  AnyEditorResource,
  DocumentResource,
  BinaryResource
} from '~/workbench/resources/editorResources'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import {
  isRecoveryPath as validRelativeRecoveryPath,
  type EditorTabRecoveryContext,
  type SerializedEditorTab
} from '~/workbench/editor/editorTabRecovery'
import {
  createWorkspaceRecoveryStore,
  sameRecoveryBytes,
  type CapturedDraft,
  type CapturedSnapshot,
  type RecoveryDraft,
  type WorkspaceRecoveryStore
} from '~/workbench/editor/workspaceRecovery'
import { storableSource } from '~/workbench/editor/sourceText'
import { leavePlaces, withLeftPlaces } from '~/workbench/editor/reloadPlaces'
import { isNotFound } from '~/shared/preview/layeredFiles'
import { isOperationRetired } from '@salplabs/ide-core/workspace'
import {
  assertPhase,
  createGenerationGate,
  phaseAllows,
  type GenerationGate
} from '@salplabs/task-queue'

/** Private recovery session phase. Host commands own begin/finish; callers see `run(project, ctx => …)` with `ctx.isCurrent()` only. */

type WorkspaceRecoveryPhase = 'idle' | 'loading' | 'ready' | 'busy' | 'stopped'
type WorkspaceRecoveryMachine = {
  phase: WorkspaceRecoveryPhase
  gate: GenerationGate
  ownerReady: boolean
}

function initialWorkspaceRecovery(): WorkspaceRecoveryMachine {
  return { phase: 'idle', gate: createGenerationGate(), ownerReady: false }
}

function beginRecoveryLoad(state: WorkspaceRecoveryMachine): {
  state: WorkspaceRecoveryMachine
  token: number
} {
  assertPhase(state.phase, ['idle', 'ready', 'busy', 'loading'] as const, 'load')
  const token = state.gate.bump()
  return { state: { phase: 'loading', gate: state.gate, ownerReady: false }, token }
}

function finishRecoveryReady(
  state: WorkspaceRecoveryMachine,
  token: number
): WorkspaceRecoveryMachine {
  if (!state.gate.isCurrent(token)) return state
  assertPhase(state.phase, ['loading', 'busy'] as const, 'ready')
  return { phase: 'ready', gate: state.gate, ownerReady: true }
}

function clearRecoveryOwner(state: WorkspaceRecoveryMachine): WorkspaceRecoveryMachine {
  state.gate.bump()
  return { phase: 'idle', gate: state.gate, ownerReady: false }
}

function stopWorkspaceRecovery(state: WorkspaceRecoveryMachine): WorkspaceRecoveryMachine {
  state.gate.dispose()
  return { phase: 'stopped', gate: state.gate, ownerReady: false }
}

function recoveryAcceptsCheckpoint(state: WorkspaceRecoveryMachine): boolean {
  return (
    phaseAllows(state.phase, ['ready', 'busy'] as const) && state.ownerReady && !state.gate.disposed
  )
}

type RecoveryRunContext = {
  isCurrent(): boolean
  /** Promote loading → ready when restore succeeds for this run. */
  becomeReady(): void
}

/** Deep recovery session — generation tokens stay inside `run`. */
function createWorkspaceRecoverySession() {
  let state = initialWorkspaceRecovery()
  return {
    get phase() {
      return state.phase
    },
    get ownerReady() {
      return state.ownerReady
    },
    get generation() {
      return state.gate.generation
    },
    isCurrent(token: number) {
      return state.gate.isCurrent(token)
    },
    acceptsCheckpoint() {
      return recoveryAcceptsCheckpoint(state)
    },
    clearOwner() {
      state = clearRecoveryOwner(state)
    },
    stop() {
      state = stopWorkspaceRecovery(state)
    },
    async run(
      owns: (token: number) => boolean,
      work: (ctx: RecoveryRunContext) => Promise<void>
    ): Promise<void> {
      const started = beginRecoveryLoad(state)
      state = started.state
      const token = started.token
      const ctx: RecoveryRunContext = {
        isCurrent: () => owns(token),
        becomeReady() {
          if (!owns(token)) return
          state = finishRecoveryReady(state, token)
        }
      }
      await work(ctx)
    }
  }
}

type RecoveryOptions = {
  documents: IdeDocuments
  project: Accessor<OpenedProject | null>
  currentProject?: () => OpenedProject | null
  subscribeProjectChange?: (
    listener: (previous: OpenedProject | null, next: OpenedProject | null) => void
  ) => () => void
  flushEditors?: () => Promise<void>
  publishBinary: (path: string, bytes: Uint8Array, dirty: boolean) => unknown
  report: (message: string, recovered?: number) => void
  store?: WorkspaceRecoveryStore
}

// Loose files retain their original host grants only for this app session.
// Their synthetic paths must never become project-backed recovery resources.
const isExternalPath = (path: unknown): boolean =>
  typeof path === 'string' &&
  path
    .replaceAll('\\', '/')
    .split('/')
    .find(part => part && part !== '.') === '__opened__'
const validRecoveryPath = (path: unknown): path is string =>
  validRelativeRecoveryPath(path) && !isExternalPath(path)

function projectOnlySnapshot<T extends CapturedSnapshot>(snapshot: T): T {
  const tabs = snapshot.tabs.filter(tab => !isExternalPath(tab.path))
  const ids = new Set(tabs.map(tab => tab.id))
  return {
    ...snapshot,
    tabs,
    documents: snapshot.documents.filter(document => validRecoveryPath(document.path)),
    drafts: snapshot.drafts.filter(draft => validRecoveryPath(draft.path)),
    groups: snapshot.groups.map(group => {
      const tabIds = group.tabIds.filter(id => ids.has(id))
      return {
        ...group,
        tabIds,
        activeTabId:
          group.activeTabId && ids.has(group.activeTabId) ? group.activeTabId : (tabIds[0] ?? null)
      }
    }),
    tabGroups: snapshot.tabGroups.map(group => ({
      ...group,
      tabIds: group.tabIds.filter(id => ids.has(id)),
      recentTabIds: group.recentTabIds.filter(id => ids.has(id))
    })),
    viewStates: Object.fromEntries(
      Object.entries(snapshot.viewStates).filter(([id]) => ids.has(id))
    )
  }
}

const isDocument = (resource: AnyEditorResource): resource is DocumentResource<unknown> =>
  resource.kind === 'document' && 'source' in resource && 'observedDisk' in resource
const isBinary = (resource: AnyEditorResource): resource is BinaryResource<unknown> =>
  resource.kind === 'binary' && 'captureDraft' in resource && 'restoreDraft' in resource

/** A replaced session fails the work it had, once. That says nothing about the drafts, so ask again. */
const repeatRetired = (work: () => Promise<void>) =>
  work().catch(cause => {
    if (!isOperationRetired(cause)) throw cause
    return work()
  })

/** Durable working copies; project files are only written by normal Save. */
export function useWorkspaceRecovery(options: RecoveryOptions) {
  const store = options.store ?? createWorkspaceRecoveryStore()
  const ready = createSignal(false)
  const error = createSignal<string | null>(null)
  const retainedPaths = createSignal<string[]>([])
  const busy = createSignal(false)
  const currentProject = options.currentProject ?? options.project
  let active: OpenedProject | null = null
  let owner: {
    project: OpenedProject
    controller: IdeDocuments['controller']
    sources: IdeDocuments['controller']['sources']
    ready: boolean
  } | null = null
  const recovery = createWorkspaceRecoverySession()
  let timer: ReturnType<typeof setTimeout> | null = null
  let tail: Promise<void> = Promise.resolve()
  let previous: CapturedSnapshot | null = null
  let retained = new Map<number, RecoveryDraft>()
  const discardedResources = new Map<string, number>()
  // The workbench is usable while it restores, so a replaced layout may hold tabs
  // the user opened meanwhile. Only tabs a restore adopted are released with it.
  const restoredTabs = new WeakSet<IdeTab>()
  const discardedOverlays = new Map<string, Uint8Array>()
  const key = (project: Pick<OpenedProject, 'origin' | 'locationKey'>) =>
    `${project.origin}:${project.locationKey}`
  const ownsDocuments = () =>
    owner !== null &&
    options.documents.controller === owner.controller &&
    owner.controller.sources === owner.sources &&
    owner.sources.active
  const sameAuthoredProject = (project: OpenedProject) =>
    ownsDocuments() && owner!.project.id === project.id && owner!.project.fs === project.fs
  const current = (project: OpenedProject, token: number) =>
    recovery.isCurrent(token) &&
    currentProject() === project &&
    active === project &&
    sameAuthoredProject(project)
  const retainedPathList = () => [...new Set([...retained.values()].map(draft => draft.path))]
  function forgetDraft(draft: RecoveryDraft) {
    for (const [id, stored] of retained) if (stored === draft) retained.delete(id)
  }
  const conflictChoicesRead = createMemo(() =>
    options.documents.resources.read().flatMap(resource => {
      if (isDocument(resource) && resource.sourceConflict.value)
        return (resource.sourcePaths ?? [])
          .filter(validRecoveryPath)
          .map(path => ({ path, canUseDisk: resource.externalSourceText.value !== null }))
      if (isBinary(resource) && resource.conflict.value)
        return (resource.sourcePaths ?? [])
          .filter(validRecoveryPath)
          .map(path => ({ path, canUseDisk: resource.externalBytes.value !== null }))
      return []
    })
  )
  const conflictChoices = conflictChoicesRead
  const conflictPathsRead = createMemo(() => [
    ...new Set(conflictChoicesRead().map(conflict => conflict.path))
  ])
  const conflictPaths = conflictPathsRead

  function fail(cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause)
    if (error[0]() !== message) options.report(message)
    error[1](() => message)
  }

  function schedule() {
    if (!recovery.acceptsCheckpoint() || !active) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void repeatRetired(checkpoint).catch(fail)
    }, 200)
  }

  function reconcileProject(project: OpenedProject | null) {
    if (project && sameAuthoredProject(project)) {
      active = project
      schedule()
      return
    }
    recovery.clearOwner()
    ready[1](false)
    active = null
    owner = null
    if (timer) clearTimeout(timer)
    timer = null
  }
  const stopProject = options.subscribeProjectChange?.((_previous, next) => reconcileProject(next))
  const stopActivation = options.documents.subscribeActivation(() =>
    reconcileProject(currentProject())
  )
  createEffect(
    () => ({
      project: options.project(),
      activation: options.documents.activationRevision()
    }),
    value => {
      reconcileProject(value.project)
    },
    { defer: true }
  )

  const stopChanges = createRoot(dispose => {
    let _nativeInitialized = false
    let areResourcesKnown = false
    // Every edit changes this one, so it must not walk the layout below.
    createEffect(
      () => {
        for (const resource of options.documents.resources.unsaved()) void resource.revision.value
        return {}
      },
      () => {
        if (areResourcesKnown) untrack(schedule)
        areResourcesKnown = true
      }
    )
    createEffect(
      () =>
        deep(
          (() => {
            const documents = options.documents
            return {
              tabs: documents.tabs(),
              groups: documents.groups(),
              tabGroups: documents.tabGroups.read().groups,
              focused: documents.focusedGroupId(),
              states: [...documents.tabState.read()].map(([id, entry]) => ({
                id,
                value: entry.read()
              }))
            }
          })()
        ),
      (_nativeNext, _nativePrevious) => {
        if (!_nativeInitialized) {
          _nativeInitialized = true
          return
        }
        untrack(schedule)
      }
    )
    return dispose
  })

  async function readText(project: OpenedProject, path: string): Promise<string | null> {
    if (!validRecoveryPath(path)) return null
    try {
      return await project.fs.readText(path)
    } catch {
      return null
    }
  }
  /**
   * The file as a draft restore compares it: its text, `null` when it is
   * confirmed missing, or `undefined` when it could not be read.
   */
  async function readTextOnDisk(
    project: OpenedProject,
    path: string
  ): Promise<string | null | undefined> {
    if (!validRecoveryPath(path)) return undefined
    try {
      return await project.fs.readText(path)
    } catch (cause) {
      return isNotFound(cause) ? null : undefined
    }
  }
  /** Bytes for a draft restore: `null` when confirmed missing, `undefined` when unreadable. */
  async function readBytesOnDisk(
    project: OpenedProject,
    path: string
  ): Promise<Uint8Array | null | undefined> {
    if (!validRecoveryPath(path)) return undefined
    try {
      return new Uint8Array(await project.fs.readBytes(path))
    } catch (cause) {
      return isNotFound(cause) ? null : undefined
    }
  }
  async function readBytes(project: OpenedProject, path: string): Promise<Uint8Array | null> {
    if (!validRecoveryPath(path)) return null
    try {
      return new Uint8Array(await project.fs.readBytes(path))
    } catch {
      return null
    }
  }

  function tabRecoveryContext(project: OpenedProject, token: number): EditorTabRecoveryContext {
    return {
      projectPath: project.locationKey,
      isCurrent: () => current(project, token),
      async readBytes(path) {
        if (!validRecoveryPath(path)) return null
        const disk = await readBytes(project, path)
        if (disk !== null) return disk
        // A missing asset can still retain its saved tab and view state.
        const draft = [...retained.values()]
          .reverse()
          .find(draft => draft.kind === 'binary' && draft.path === path)
        return draft?.kind === 'binary' ? new Uint8Array(draft.bytes) : null
      }
    }
  }

  /**
   * Re-open tabs the user opened while the saved layout loaded, after it: they are
   * the latest intent, so the last one ends up focused. A restored tab for the same
   * view wins over its duplicate, in any group: pathless tabs (agent threads, Create
   * Feature) carry an empty path that the focused-group path match never finds.
   */
  function adoptTabsOpenedDuringRestore(opened: IdeTab[]) {
    const host = options.documents.tabHost
    const groups = options.documents.groupStore
    for (const tab of opened) {
      const identity = host.identity(tab)
      const duplicate = groups
        .listGroups()
        .flatMap(group => group.tabIds.map(id => ({ group, tab: groups.getTab(id) })))
        .find(entry => entry.tab && entry.tab !== tab && host.identity(entry.tab) === identity)
      if (duplicate?.tab) {
        groups.setActive(duplicate.group.id, duplicate.tab.id)
        host.releaseRecoveryTab(tab)
        continue
      }
      // `openEditorTab` releases the previews it replaces.
      const result = options.documents.openEditorTab(
        tab as IdeTab & { path: string },
        existing => host.identity(existing) === host.identity(tab),
        { preserveViewIdentity: true }
      )
      if (result.tab !== tab) host.releaseRecoveryTab(tab)
    }
  }

  async function openDraftTab(
    draft: RecoveryDraft,
    project: OpenedProject,
    token: number
  ): Promise<void> {
    const host = options.documents.tabHost
    const candidate = await host.openDraft(draft, tabRecoveryContext(project, token))
    if (!candidate) return
    if (!current(project, token)) {
      host.releaseRecoveryTab(candidate)
      return
    }
    let adopted = false
    try {
      const opened = options.documents.openEditorTab(
        candidate,
        tab => host.identity(tab) === host.identity(candidate)
      )
      if (opened.tab !== candidate) host.releaseRecoveryTab(candidate)
      adopted = true
      // Recovery owns this tab: a later restore replaces it instead of re-adopting it.
      restoredTabs.add(opened.tab)
      host.acquire(opened.tab)
    } finally {
      if (!adopted) host.releaseRecoveryTab(candidate)
    }
  }

  async function capture(project: OpenedProject, token: number): Promise<CapturedSnapshot | null> {
    const controller = options.documents.controller
    await options.flushEditors?.()
    if (!current(project, token)) return null
    await controller.flush()
    if (!current(project, token)) return null
    const documents = options.documents
    const drafts = new Map<string | number, CapturedDraft>(retained)
    const resourceDraftGroups = await Promise.all(
      [...untrack(documents.resources.unsaved)].map(
        async (resource): Promise<Array<[string, CapturedDraft]> | null> => {
          const paths = resource.sourcePaths ?? []
          if (paths.length && paths.every(path => !validRecoveryPath(path))) return []
          if (discardedResources.get(resource.identity) === resource.revision.value) return []
          if (resource.captureSessionDraft) {
            if (paths.some(path => !validRecoveryPath(path))) return []
            const session = await resource.captureSessionDraft()
            if (!current(project, token)) return null
            const path = resource.sourcePaths?.[0]
            return session && path && validRecoveryPath(path)
              ? [[path, { kind: 'session', path, ...session }]]
              : []
          }
          if (resource.captureRecovery) {
            const recovered = await resource.captureRecovery()
            if (!current(project, token)) return null
            return recovered
              .filter(draft => validRecoveryPath(draft.path))
              .map(draft => [draft.path, { kind: 'binary', ...draft }])
          }
          const entries: Array<[string, CapturedDraft]> = []
          for (const path of paths) {
            if (!validRecoveryPath(path)) continue
            if (isDocument(resource)) {
              entries.push([
                path,
                {
                  kind: 'text',
                  path,
                  source: storableSource(resource.snapshot()),
                  baseline: resource.diskBaseline()
                }
              ])
            } else if (isBinary(resource) && !/\.jsonc?$/i.test(path)) {
              const bytes = await resource.captureDraft()
              if (!current(project, token)) return null
              entries.push([
                path,
                // Bytes never read from disk are an unknown baseline, not a missing file.
                { kind: 'binary', path, bytes, baseline: resource.observedDisk() ?? undefined }
              ])
            }
          }
          return entries
        }
      )
    )
    if (!current(project, token)) return null
    for (const group of resourceDraftGroups) {
      if (!group) return null
      for (const [path, draft] of group) drafts.set(path, draft)
    }
    const seenOverlays = new Set<string>()
    const pendingOverlays = documents.controller.sources.capture().filter(overlay => {
      if (
        drafts.has(overlay.path) ||
        seenOverlays.has(overlay.path) ||
        !validRecoveryPath(overlay.path)
      )
        return false
      if (sameRecoveryBytes(discardedOverlays.get(overlay.path) ?? null, overlay.bytes))
        return false
      seenOverlays.add(overlay.path)
      return true
    })
    const overlayDrafts = await Promise.all(
      pendingOverlays.map(async overlay => {
        const last = previous?.drafts.find(
          draft => draft.path === overlay.path && draft.kind === 'binary'
        )
        return {
          kind: 'binary' as const,
          path: overlay.path,
          bytes: overlay.bytes,
          baseline:
            last?.kind === 'binary' ? last.baseline : await readBytesOnDisk(project, overlay.path)
        }
      })
    )
    if (!current(project, token)) return null
    for (const draft of overlayDrafts) drafts.set(draft.path, draft)
    // Only serializable editor view state is persisted; object URLs are recreated.
    const tabs = documents
      .tabs()
      .filter(
        tab =>
          tab.kind !== 'diff' &&
          documents.tabHost.sourcePaths(tab).every(path => !isExternalPath(path))
      )
      .map(tab => {
        const copy: SerializedEditorTab = { ...tab }
        delete copy.lifecycle
        delete copy.presentation
        delete copy.objectUrl
        delete copy.projectPath
        return copy
      })
    return projectOnlySnapshot({
      version: 1,
      projectKey: key(project),
      updatedAt: Date.now(),
      groups: documents.groups(),
      tabGroups: documents.tabGroups.read().groups,
      focusedGroupId: documents.focusedGroupId(),
      tabs: JSON.parse(JSON.stringify(tabs)) as SerializedEditorTab[],
      documents: documents.files().map(({ id, path }) => ({ id, path })),
      viewStates: JSON.parse(JSON.stringify(documents.tabState.snapshot())),
      drafts: [...drafts.values()]
    })
  }

  function checkpoint(): Promise<void> {
    const project = active
    const token = recovery.generation
    if (!project || !recovery.ownerReady) return tail
    const operation = async () => {
      if (!current(project, token)) return
      try {
        const snapshot = await capture(project, token)
        if (!snapshot) return
        await store.save(snapshot)
        if (current(project, token)) {
          previous = snapshot
          error[1](() => null)
        }
      } catch (cause) {
        if (current(project, token)) throw cause
      }
    }
    const pending = tail.then(operation, operation)
    tail = pending.catch(() => undefined)
    return pending
  }

  async function replayBinary(
    draft: Extract<RecoveryDraft, { kind: 'binary' }>,
    project: OpenedProject,
    token: number
  ): Promise<boolean> {
    const disk = await readBytesOnDisk(project, draft.path)
    if (!current(project, token)) return false
    if (sameRecoveryBytes(new Uint8Array(draft.bytes), disk ?? null)) return true
    let resource = options.documents.resources.forPath(draft.path).find(isBinary)
    if (!resource) {
      await openDraftTab(draft, project, token)
      resource = options.documents.resources.forPath(draft.path).find(isBinary)
    }
    if (!resource) return false
    await resource.flush()
    if (!current(project, token) || resource.dirty.value) return false
    if (
      !(await resource.restoreDraft(
        new Uint8Array(draft.bytes),
        draft.baseline === undefined ? undefined : draft.baseline && new Uint8Array(draft.baseline),
        disk
      ))
    )
      return false
    if (!current(project, token)) return false
    await options.publishBinary(draft.path, new Uint8Array(draft.bytes), true)
    return true
  }

  async function replaySession(
    draft: Extract<RecoveryDraft, { kind: 'session' }>,
    project: OpenedProject,
    token: number
  ): Promise<boolean> {
    let resource = options.documents.resources
      .forPath(draft.path)
      .find(resource => resource.restoreSessionDraft)
    if (!resource) {
      await openDraftTab(draft, project, token)
      resource = options.documents.resources
        .forPath(draft.path)
        .find(resource => resource.restoreSessionDraft)
    }
    if (!current(project, token) || !resource || resource.dirty.value) return false
    return await resource.restoreSessionDraft!(draft.value)
  }

  /** Load a project's journal while the project itself opens; `open` then picks it up. */
  function prefetch(project: Pick<OpenedProject, 'origin' | 'locationKey'>) {
    if (recovery.phase === 'stopped') return
    store.prefetch?.(key(project))
  }

  /** `layoutRestored` fires once saved tabs are published; draft replay and flushes continue afterwards. */
  async function open(project: OpenedProject, hooks?: { layoutRestored?: () => void }) {
    if (recovery.phase === 'stopped' || currentProject() !== project) return
    if (sameAuthoredProject(project) && owner?.ready === true) {
      active = project
      schedule()
      return
    }
    active = project
    owner = {
      project,
      controller: options.documents.controller,
      sources: options.documents.controller.sources,
      ready: false
    }
    ready[1](() => false)
    discardedResources.clear()
    discardedOverlays.clear()
    previous = null
    retained = new Map()
    retainedPaths[1](() => [])
    await recovery.run(
      token => current(project, token),
      async ctx => {
        // Generation at run admission — used by helpers that still take a token.
        const loadToken = recovery.generation
        try {
          await tail
          const stored = await store.load(key(project))
          const snapshot = stored ? projectOnlySnapshot(stored) : null
          if (!ctx.isCurrent()) return
          previous = snapshot
          if (snapshot) {
            // Failed copies and newer working copies may share a source path.
            // Keep each copy independently; the newest draft is replayed first.
            retained = new Map(snapshot.drafts.map((draft, index) => [index, draft]))
            retainedPaths[1](() => retainedPathList())
            const draftsToRestore = [...snapshot.drafts].reverse()
            const documentIds = new Map<string, string>()
            const missing = new Set<string>()
            // Disk reads are independent; start them together and process in order.
            const documentReads = snapshot.documents.map(document =>
              validRecoveryPath(document.path) ? readText(project, document.path) : null
            )
            const draftReads = draftsToRestore.map(draft =>
              draft.kind === 'text' && validRecoveryPath(draft.path)
                ? readTextOnDisk(project, draft.path)
                : null
            )
            // Avoid unhandled rejections if we return early before awaiting a read.
            for (const pending of [...documentReads, ...draftReads]) pending?.catch(() => {})
            for (const [documentIndex, document] of snapshot.documents.entries()) {
              if (!validRecoveryPath(document.path)) continue
              const draft = snapshot.drafts.find(
                draft => draft.kind === 'text' && draft.path === document.path
              )
              const disk = await documentReads[documentIndex]!
              if (!ctx.isCurrent()) return
              if (disk === null && !draft) {
                missing.add(document.path)
                continue
              }
              const opened = options.documents.openInBackground({
                id: document.id,
                path: document.path,
                content: disk ?? '',
                dirty: false
              })
              documentIds.set(document.id, opened.id)
            }
            for (const [draftIndex, draft] of draftsToRestore.entries()) {
              if (draft.kind !== 'text' || !validRecoveryPath(draft.path)) continue
              const disk = await draftReads[draftIndex]!
              if (!ctx.isCurrent()) return
              options.documents.openInBackground({
                path: draft.path,
                content: disk ?? '',
                dirty: false
              })
              const resource = options.documents.getResource(draft.path)
              if (
                resource &&
                (!resource.snapshot().dirty || resource.snapshot().source === draft.source)
              ) {
                if (disk === draft.source) {
                  await resource.load(disk, true)
                  forgetDraft(draft)
                } else if (await resource.restoreDraft(draft.source, draft.baseline, disk))
                  forgetDraft(draft)
              }
            }
            const tabs: IdeTab[] = []
            let adopted = false
            try {
              const descriptors: SerializedEditorTab[] = []
              for (const stored of snapshot.tabs) {
                if (typeof stored.path === 'string' && missing.has(stored.path)) continue
                const descriptor = { ...stored }
                if (typeof descriptor.documentId === 'string') {
                  if (!validRecoveryPath(stored.path)) continue
                  const documentId =
                    documentIds.get(descriptor.documentId) ??
                    options.documents.getByPath(stored.path)?.id
                  if (!documentId) continue
                  descriptor.documentId = documentId
                }
                descriptors.push(descriptor)
              }
              // Tab restores are independent disk and module loads: start them together and adopt in stored order.
              const restores = await Promise.allSettled(
                descriptors.map(descriptor =>
                  options.documents.tabHost.restoreTab(descriptor, {
                    projectPath: project.locationKey,
                    isCurrent: () => ctx.isCurrent(),
                    async readBytes(path) {
                      if (!validRecoveryPath(path)) return null
                      const disk = await readBytes(project, path)
                      if (disk !== null) return disk
                      const draft = [...retained.values()]
                        .reverse()
                        .find(draft => draft.kind === 'binary' && draft.path === path)
                      return draft?.kind === 'binary' ? new Uint8Array(draft.bytes) : null
                    }
                  })
                )
              )
              const settled: (IdeTab | null)[] = restores.map(result =>
                result.status === 'fulfilled' ? result.value : null
              )
              const failure = restores.find(
                (result): result is PromiseRejectedResult => result.status === 'rejected'
              )
              if (failure || !ctx.isCurrent()) {
                for (const tab of settled)
                  if (tab) options.documents.tabHost.releaseRecoveryTab(tab)
                if (failure) throw failure.reason
                return
              }
              for (const tab of settled) {
                if (!tab) continue
                if (options.documents.tabHost.sourcePaths(tab).every(path => !isExternalPath(path)))
                  tabs.push(tab)
                else options.documents.tabHost.releaseRecoveryTab(tab)
              }
              options.documents.tabState.seed(withLeftPlaces(key(project), snapshot.viewStates))
              const replaced = options.documents.tabs()
              const kept = new Set(tabs)
              const openedDuringRestore = replaced.filter(
                tab => !restoredTabs.has(tab) && !kept.has(tab)
              )
              options.documents.groupStore.restoreLayout(
                snapshot.groups,
                tabs,
                snapshot.focusedGroupId,
                snapshot.tabGroups
              )
              adopted = true
              for (const tab of tabs) restoredTabs.add(tab)
              // A failed first restore may already own cold preview allocations.
              // Replacing its layout transfers ownership only to the revived tabs.
              const reopen = new Set<IdeTab>(openedDuringRestore)
              for (const tab of replaced)
                if (!kept.has(tab) && !reopen.has(tab))
                  options.documents.tabHost.releaseRecoveryTab(tab)
              adoptTabsOpenedDuringRestore(openedDuringRestore)
            } finally {
              if (!adopted)
                for (const tab of tabs) options.documents.tabHost.releaseRecoveryTab(tab)
            }
            if (ctx.isCurrent()) {
              markStartup(STARTUP_MARKS.tabsRestored)
              hooks?.layoutRestored?.()
            }
            await whenSettled()
            if (!ctx.isCurrent()) return
            // Only draft owners need background sessions. Clean hidden views stay dormant.
            for (const tab of tabs) {
              if (!ctx.isCurrent()) return
              const paths = options.documents.tabHost.sourcePaths(tab)
              if (
                !draftsToRestore.some(draft => draft.kind !== 'text' && paths.includes(draft.path))
              )
                continue
              try {
                options.documents.tabHost.acquire(tab)
              } catch (cause) {
                fail(cause)
              }
            }
            await repeatRetired(() => options.documents.controller.flush())
            if (!ctx.isCurrent()) return
            for (const draft of draftsToRestore) {
              if (draft.kind !== 'binary' || !validRecoveryPath(draft.path)) continue
              if (!ctx.isCurrent()) return
              try {
                if (await replayBinary(draft, project, loadToken)) forgetDraft(draft)
              } catch (cause) {
                fail(cause)
              }
            }
            for (const draft of draftsToRestore) {
              if (draft.kind !== 'session' || !validRecoveryPath(draft.path)) continue
              if (!ctx.isCurrent()) return
              try {
                if (await replaySession(draft, project, loadToken)) forgetDraft(draft)
              } catch (cause) {
                fail(cause)
              }
            }
            retainedPaths[1](() => retainedPathList())
            if (snapshot.drafts.length)
              options.report(
                retained.size
                  ? `${retained.size} draft(s) could not be opened and remain in recovery storage.`
                  : 'Recovered unsaved changes. Review and save them when ready.',
                snapshot.drafts.length - retained.size
              )
          }
          if (!ctx.isCurrent()) return
          if (owner) owner.ready = true
          ctx.becomeReady()
          ready[1](true)
          schedule()
        } catch (cause) {
          // Never replace a journal that failed to load or restore.
          if (ctx.isCurrent()) fail(cause)
        }
      }
    )
  }

  /** Snapshot the current generation for short ops that do not bump the gate. */
  function withGeneration<T>(
    work: (isCurrent: () => boolean, token: number) => Promise<T>
  ): Promise<T | undefined> {
    const project = active
    const token = recovery.generation
    if (!project) return Promise.resolve(undefined)
    return work(() => current(project, token), token)
  }

  async function discard() {
    await withGeneration(async isCurrent => {
      const controller = options.documents.controller
      if (!isCurrent()) return
      await options.flushEditors?.()
      if (!isCurrent()) return
      await controller.flush()
      if (!isCurrent()) return
      for (const resource of options.documents.resources.list())
        discardedResources.set(resource.identity, resource.revision.value)
      for (const overlay of options.documents.controller.sources.capture())
        discardedOverlays.set(overlay.path, overlay.bytes)
      // Drafts that couldn't be opened aren't among the changes the user discards here.
      // They stay until `discardRetained`.
      await checkpoint()
    })
  }

  /** A cancelled project picker leaves the original working copies alive. */
  async function resumeDiscarded() {
    discardedResources.clear()
    discardedOverlays.clear()
    await checkpoint()
  }

  async function retry() {
    const project = active ?? currentProject()
    if (!project || busy[0]()) return
    busy[1](() => true)
    const token = recovery.generation
    try {
      if (!recovery.ownerReady) await open(project)
      else {
        for (const draft of retained.values()) {
          if (!current(project, token)) return
          const path = draft.path
          if (!validRecoveryPath(path)) continue
          if (draft.kind === 'session' && (await replaySession(draft, project, token)))
            forgetDraft(draft)
          if (draft.kind === 'binary' && (await replayBinary(draft, project, token)))
            forgetDraft(draft)
          if (draft.kind === 'text') {
            const disk = await readTextOnDisk(project, path)
            if (!current(project, token)) return
            options.documents.openInBackground({ path, content: disk ?? '', dirty: false })
            const resource = options.documents.getResource(path)
            if (
              resource &&
              !resource.snapshot().dirty &&
              (await resource.restoreDraft(draft.source, draft.baseline, disk))
            )
              forgetDraft(draft)
          }
        }
        for (const path of conflictPaths()) {
          for (const resource of options.documents.resources.forPath(path)) {
            if (isDocument(resource) && resource.snapshot().sourceConflict) {
              const revision = resource.snapshot().revision
              const disk = await readText(project, path)
              if (current(project, token)) resource.observeExternalSource(disk, revision)
            } else if (isBinary(resource) && resource.conflict.value) {
              const disk = await readBytes(project, path)
              if (current(project, token) && resource.conflict.value)
                resource.observeExternalBytes(disk)
            }
          }
        }
        if (!current(project, token)) return
        retainedPaths[1](() => retainedPathList())
        await checkpoint()
      }
    } catch (cause) {
      if (current(project, token)) fail(cause)
    } finally {
      busy[1](() => false)
    }
  }

  async function discardRetained() {
    await withGeneration(async isCurrent => {
      if (!isCurrent()) return
      const pending = new Map(retained)
      const pendingDrafts = new Set<CapturedDraft>(pending.values())
      const previousSnapshot = previous
      try {
        retained.clear()
        if (recovery.ownerReady) await checkpoint()
        else if (previousSnapshot) {
          const next = {
            ...previousSnapshot,
            drafts: previousSnapshot.drafts.filter(draft => !pendingDrafts.has(draft))
          }
          await store.save(next)
          if (isCurrent()) previous = next
        }
        if (isCurrent()) retainedPaths[1](() => [])
      } catch (cause) {
        if (!isCurrent()) return
        retained = pending
        fail(cause)
      }
    })
  }

  async function resolveConflict(path: string, useDisk: boolean) {
    if (!validRecoveryPath(path)) return
    const project = active
    if (!project || busy[0]()) return
    busy[1](() => true)
    const token = recovery.generation
    try {
      for (const resource of options.documents.resources.forPath(path)) {
        const revision = isDocument(resource)
          ? resource.snapshot().revision
          : resource.revision.value
        if (isDocument(resource) && resource.snapshot().sourceConflict) {
          const disk = await readText(project, path)
          if (!current(project, token) || resource.snapshot().revision !== revision)
            throw new Error('The working copy changed while resolving the conflict. Try again.')
          if (useDisk && disk === null)
            throw new Error(
              'The project file is unavailable. Keep the editor changes to recreate it, or restore the file before trying again.'
            )
          if (!resource.observeExternalSource(disk, revision))
            throw new Error('The working copy changed while resolving the conflict. Try again.')
          if (!(await resource.resolveConflict(useDisk, revision)))
            throw new Error('The working copy changed while resolving the conflict. Try again.')
        } else if (isBinary(resource) && resource.conflict.value) {
          const disk = await readBytes(project, path)
          if (!current(project, token) || resource.revision.value !== revision)
            throw new Error('The working copy changed while resolving the conflict. Try again.')
          if (useDisk && disk === null)
            throw new Error(
              'The project file is unavailable. Keep the editor changes to recreate it, or restore the file before trying again.'
            )
          resource.observeExternalBytes(disk)
          if (!(await resource.resolveConflict(useDisk, revision)))
            throw new Error('The working copy changed while resolving the conflict. Try again.')
        }
      }
      await checkpoint()
    } catch (cause) {
      if (current(project, token)) fail(cause)
    } finally {
      busy[1](() => false)
    }
  }

  async function download() {
    try {
      const project = active
      let snapshot = previous
      if (project && recovery.ownerReady) {
        try {
          snapshot = await capture(project, recovery.generation)
        } catch (cause) {
          fail(cause)
        }
      }
      if (!snapshot) return
      const json = JSON.stringify(
        snapshot,
        (_key, value) => (value instanceof Uint8Array ? Array.from(value) : value),
        2
      )
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = 'salp-recovered-work.json'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (cause) {
      fail(cause)
    }
  }

  const background = () => {
    if (typeof document === 'undefined' || document.visibilityState === 'hidden')
      void repeatRetired(checkpoint).catch(fail)
  }
  const leaving = () => {
    if (active && recovery.ownerReady)
      leavePlaces(key(active), options.documents.tabState.openPlaces())
    background()
  }
  function dispose() {
    if (recovery.phase === 'stopped') return
    recovery.stop()
    if (timer) clearTimeout(timer)
    timer = null
    stopProject?.()
    stopActivation()
    stopChanges()
    void store.dispose?.().catch(fail)
  }
  if (getOwner()) {
    onSettled(() => {
      if (typeof window !== 'undefined') window.addEventListener('pagehide', leaving)
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', background)
    })
    onCleanup(() => {
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', leaving)
      if (typeof document !== 'undefined')
        document.removeEventListener('visibilitychange', background)
      // Owner disposal does not await async cleanup. Child editors revoke their services
      // and resources immediately, so encoding here could replace the journal
      // with a partially disposed workspace. Preserve the last checkpoint.
      dispose()
    })
  }
  return {
    ready,
    error,
    retainedPaths,
    conflictPaths,
    conflictChoices,
    busy,
    open,
    prefetch,
    checkpoint,
    schedule,
    discard,
    resumeDiscarded,
    discardRetained,
    resolveConflict,
    retry,
    download,
    dispose
  }
}

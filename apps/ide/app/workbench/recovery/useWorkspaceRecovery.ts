import { SerialQueue } from '@salplabs/task-queue'
import {
  createEffect,
  createMemo,
  createRoot,
  deep,
  getOwner,
  onCleanup,
  onSettled,
  untrack
} from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { isOperationRetired } from '@salplabs/ide-core/workspace'
import { whenSettled } from '~/shared/settled'
import { Cell } from '~/shared/cell'
import type { ProjectSelection } from '~/project/projectOperation'
import { STARTUP_MARKS, markStartup } from '~/shared/startupMarks'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import { waitForPaneEdits } from '~/workbench/resources/resourcePendingWork'
import {
  filterLayout,
  isDocument,
  isDraftPath,
  isExternalPath,
  RecoveryCapture
} from './recoveryCapture'
import { createRecoveryConflicts } from './recoveryConflicts'
import { createRecoveryRestore } from './recoveryRestore'
import { leavePlaces } from './reloadPlaces'
import {
  createWorkspaceRecoveryStore,
  type RecoveredWork,
  type RecoveryDraft,
  type WorkspaceRecoveryStore
} from './workspaceRecovery'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'

type RecoveryOptions = {
  documents: WorkspaceDocuments
  workspace: ProjectSelection
  publishBinary: (path: string, bytes: Uint8Array, dirty: boolean) => unknown
  report: (message: string, recovered?: number) => void
  store?: WorkspaceRecoveryStore
}

/** The recovery of a project since it was opened. Opening it again makes another one. */
type Session = {
  /** Replaced when only its name changes. */
  project: OpenedProject
  readonly sources: WorkspaceDocuments['controller']['sources']
  readonly capture: RecoveryCapture
  readonly restore: ReturnType<typeof createRecoveryRestore>
  /** Drafts that are in no editor. They stay stored until they can be opened or are discarded. */
  readonly retained: Cell<ReadonlyMap<number, RecoveryDraft>>
  /** What was stored, until all of it is restored. */
  loaded: RecoveredWork | null
}

/**
 * ```
 * closed → restoring → recording
 *            ↓   ↑
 *           failed
 * ```
 * Opening a project starts to restore, and closing it leads to `closed` from everywhere. The stored
 * work only changes while `recording`, so a failed restore can be repeated.
 */
type State =
  | { readonly name: 'closed' | 'stopped'; readonly session?: undefined }
  | { readonly name: 'restoring' | 'failed' | 'recording'; readonly session: Session }

const CHECKPOINT_DELAY = 200

const keyOf = (project: Pick<OpenedProject, 'origin' | 'locationKey'>) =>
  `${project.origin}:${project.locationKey}`

/** A replaced session fails the work it had, once. That says nothing about the drafts, so ask again. */
const repeatRetired = (work: () => Promise<void>) =>
  work().catch(cause => {
    if (!isOperationRetired(cause)) throw cause
    return work()
  })

/** Files opened without a project can't be read in the next session. */
const withoutExternalFiles = (work: RecoveredWork): RecoveredWork => ({
  ...filterLayout(work, tab => !isExternalPath(tab.path)),
  drafts: work.drafts.filter(draft => isDraftPath(draft.path))
})

/** Stores unsaved work while it is edited and brings it back. Only a normal save writes files. */
export function useWorkspaceRecovery(options: RecoveryOptions) {
  const { documents, workspace } = options
  const store = options.store ?? createWorkspaceRecoveryStore()
  const state = new Cell<State>({ name: 'closed' })
  const error = new Cell<string | null>(null)
  const busy = new Cell(false)
  const conflicts = createRecoveryConflicts(documents.resources)
  const restoredTabs = new WeakSet<EditorTab>()
  let timer: ReturnType<typeof setTimeout> | undefined
  /** Checkpoints run one after the other. */
  const checkpoints = new SerialQueue({ defer: true })
  function waitForCheckpoints(): Promise<void> {
    return (
      checkpoints.pending?.then(
        () => {},
        () => {}
      ) ?? Promise.resolve()
    )
  }

  const retainedPaths = createMemo(() => {
    const { name, session } = state.value
    if (!session || name === 'restoring') return []
    return [...new Set([...session.retained.value.values()].map(draft => draft.path))]
  })

  /** Whether the documents still are those of the session, and the project is the same folder. */
  const belongsTo = (session: Session, project: OpenedProject | null) =>
    documents.controller.sources === session.sources &&
    session.sources.active &&
    project?.id === session.project.id &&
    project.fs === session.project.fs
  const isCurrent = (session: Session) =>
    state.now.session === session && belongsTo(session, workspace.projectNow())

  function fail(cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause)
    if (error.now !== message) options.report(message)
    error.set(message)
  }

  function schedule() {
    if (state.now.name !== 'recording') return
    clearTimeout(timer)
    timer = setTimeout(() => void storeNow().catch(fail), CHECKPOINT_DELAY)
  }

  function followProject(project: OpenedProject | null) {
    const { session } = state.now
    if (!session) return
    if (project && belongsTo(session, project)) {
      session.project = project
      schedule()
      return
    }
    clearTimeout(timer)
    state.set({ name: 'closed' })
  }

  /** A document snapshot already includes typing that has yet to reach the project. */
  async function collectInput(session: Session): Promise<boolean> {
    if (!isCurrent(session)) return false
    await Promise.all(
      Array.from(documents.tabHost.panesNow(), async pane => {
        if (pane.hasPendingEdits?.()) await pane.flush?.()
      })
    )
    if (!isCurrent(session)) return false
    // A studio can already have submitted its edit. Typing goes straight into the snapshot.
    const edits: Promise<unknown>[] = []
    for (const resource of documents.resources.list()) {
      const queued = waitForPaneEdits(resource)
      if (queued) edits.push(queued)
      if (isDocument(resource) && resource.hasPendingEdits?.()) edits.push(resource.flushEdits())
    }
    if (edits.length) await Promise.all(edits)
    return isCurrent(session)
  }

  /** Discard and download also wait for writes and edits submitted by detached panes. */
  async function settleEdits(session: Session): Promise<boolean> {
    if (!(await collectInput(session))) return false
    await documents.controller.flush()
    return isCurrent(session)
  }

  async function storeChanges(session: Session): Promise<void> {
    const { capture, project, retained } = session
    // If the stored copy is gone, a second try stores everything.
    for (let attempt = 0; attempt < 2; attempt++) {
      const next = await capture.capture(retained.now, () => isCurrent(session))
      if (!next || (next.isEmpty && !next.isComplete)) return
      if (await store.save(keyOf(project), next.change, next.isComplete)) {
        capture.commit(next)
        return
      }
      capture.reset()
    }
    throw new Error('The recovery copy of this workspace could not be kept.')
  }

  function checkpoint(): Promise<void> {
    const { name, session } = state.now
    if (name !== 'recording') return waitForCheckpoints()
    return checkpoints.enqueue(async () => {
      try {
        if (!(await collectInput(session))) return
        await storeChanges(session)
        if (isCurrent(session)) error.set(null)
      } catch (cause) {
        if (isCurrent(session)) throw cause
      }
    })
  }

  /** Background copies report errors locally. A closing command needs to know if this fails. */
  const storeNow = () => repeatRetired(checkpoint)

  function createSession(project: OpenedProject): Session {
    const retained = new Cell<ReadonlyMap<number, RecoveryDraft>>(new Map())
    const session: Session = {
      project,
      sources: documents.controller.sources,
      capture: new RecoveryCapture(documents, project.fs),
      restore: createRecoveryRestore({
        documents,
        project,
        projectKey: keyOf(project),
        isCurrent: () => isCurrent(session),
        draftsNow: () => [...retained.now.values()].reverse(),
        publishBinary: options.publishBinary,
        restoredTabs
      }),
      retained,
      loaded: null
    }
    return session
  }

  const forget = ({ retained }: Session, draft: RecoveryDraft) =>
    retained.set(new Map([...retained.now].filter(([, other]) => other !== draft)))

  /** Brings back what is stored. `layoutRestored` runs as soon as the tabs are there. */
  async function restoreWork(session: Session, layoutRestored?: () => void): Promise<void> {
    const { project, restore, retained } = session
    await waitForCheckpoints()
    const stored = await store.load(keyOf(project))
    if (!isCurrent(session) || !stored) return
    const work = withoutExternalFiles(stored)
    session.loaded = work
    // A file can have several drafts. Each stays on its own until an editor has it.
    retained.set(new Map(work.drafts.entries()))
    const missing = await restore.restoreTexts(work, draft => forget(session, draft))
    if (!isCurrent(session)) return
    const tabs = await restore.restoreTabs(work, missing)
    if (!isCurrent(session)) return
    markStartup(STARTUP_MARKS.tabsRestored)
    layoutRestored?.()
    await whenSettled()
    if (!isCurrent(session)) return
    await restore.acquireOwners(tabs, fail)
    if (!isCurrent(session)) return
    await repeatRetired(() => documents.controller.flush())
    const others = work.drafts.toReversed().filter(draft => draft.kind !== 'text')
    // A world may use the files of the other drafts.
    for (const kind of ['binary', 'session'])
      for (const draft of others) {
        if (draft.kind !== kind) continue
        if (!isCurrent(session)) return
        try {
          if (await restore.replay(draft)) forget(session, draft)
        } catch (cause) {
          fail(cause)
        }
      }
    if (!isCurrent(session) || !work.drafts.length) return
    const left = retained.now.size
    options.report(
      left
        ? `${left} draft(s) could not be opened and remain in recovery storage.`
        : 'Recovered unsaved changes. Review and save them when ready.',
      work.drafts.length - left
    )
  }

  /** `layoutRestored` fires once saved tabs are published; draft replay and flushes continue afterwards. */
  async function open(project: OpenedProject, hooks?: { layoutRestored?: () => void }) {
    if (state.now.name === 'stopped' || workspace.projectNow() !== project) return
    if (state.now.name === 'recording' && belongsTo(state.now.session, project)) {
      followProject(project)
      return
    }
    const session = createSession(project)
    state.set({ name: 'restoring', session })
    try {
      await restoreWork(session, hooks?.layoutRestored)
      if (!isCurrent(session)) return
      session.loaded = null
      state.set({ name: 'recording', session })
      schedule()
    } catch (cause) {
      if (!isCurrent(session)) return
      state.set({ name: 'failed', session })
      fail(cause)
    }
  }

  /** Loads the stored work while the project itself opens. `open` then uses it. */
  function prefetch(project: Pick<OpenedProject, 'origin' | 'locationKey'>) {
    if (state.now.name !== 'stopped') store.prefetch?.(keyOf(project))
  }

  /** The user gives up `edits`. Drafts that are in no editor stay. */
  async function discard(edits: DiscardedEdits) {
    const { session } = state.now
    if (!session || !isCurrent(session)) return
    // Edits that arrive while the editors finish are newer than `edits`.
    session.capture.discard(edits)
    if (await settleEdits(session)) await checkpoint()
  }

  /** A cancelled project picker leaves the original working copies alive. */
  async function resumeDiscarded() {
    state.now.session?.capture.resumeDiscarded()
    await checkpoint()
  }

  /** Runs a command of the recovery notice. Only one runs at a time. */
  async function runCommand(work: () => Promise<void>) {
    const { session } = state.now
    if (busy.now) return
    busy.set(true)
    try {
      await work()
    } catch (cause) {
      if (session && isCurrent(session)) fail(cause)
    } finally {
      busy.set(false)
    }
  }

  const retry = () =>
    runCommand(async () => {
      const { name, session } = state.now
      if (name !== 'recording') {
        const project = workspace.projectNow()
        if (project) await open(project)
        return
      }
      for (const draft of [...session.retained.now.values()].reverse()) {
        if (await session.restore.replay(draft)) forget(session, draft)
        if (!isCurrent(session)) return
      }
      await conflicts.refresh(session.project.fs, () => isCurrent(session))
      if (isCurrent(session)) await checkpoint()
    })

  const resolveConflict = (path: string, useDisk: boolean) =>
    runCommand(async () => {
      const { session } = state.now
      if (!session || !isDraftPath(path)) return
      await conflicts.resolve(path, useDisk, session.project.fs, () => isCurrent(session))
      await checkpoint()
    })

  async function discardRetained() {
    const { name, session } = state.now
    if (!session || !isCurrent(session)) return
    const { retained, loaded } = session
    const discarded = retained.now
    retained.set(new Map())
    try {
      if (name === 'recording') await checkpoint()
      else if (loaded) {
        const given = new Set(discarded.values())
        const { viewStates, drafts, ...layout } = loaded
        const kept = drafts.filter(draft => !given.has(draft))
        await store.save(
          keyOf(session.project),
          {
            layout,
            viewStates: new Map(Object.entries(viewStates)),
            drafts: new Map(kept.entries())
          },
          true
        )
        session.loaded = { ...loaded, drafts: kept }
      }
    } catch (cause) {
      if (!isCurrent(session)) return
      retained.set(discarded)
      fail(cause)
    }
  }

  /** All unsaved work as it is now, or as it was stored if it could not be restored. */
  async function readWork(): Promise<RecoveredWork | null> {
    const { name, session } = state.now
    if (!session) return null
    if (name !== 'recording') return session.loaded
    if (!(await settleEdits(session))) return null
    const all = new RecoveryCapture(documents, session.project.fs)
    const now = await all.capture(session.retained.now, () => isCurrent(session))
    return now && RecoveryCapture.contentsOf(now)
  }

  async function download() {
    try {
      const work = await readWork()
      if (!work) return
      const json = JSON.stringify(
        work,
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

  const stopFollowing = [
    workspace.subscribeProjectChange((_previous, next) => followProject(next)),
    documents.subscribeActivation(() => followProject(workspace.projectNow())),
    createRoot(dispose => {
      // A save can finish after a checkpoint of newer typing. The draft then has a new baseline.
      createEffect(
        () => Object.keys(documents.resources.savingPaths),
        () => untrack(schedule),
        { defer: true }
      )
      // Every edit changes this one, so it must not walk the layout below.
      createEffect(
        () => {
          for (const resource of documents.resources.unsaved()) void resource.revision.value
          return {}
        },
        () => untrack(schedule),
        { defer: true }
      )
      createEffect(
        () =>
          deep({
            tabs: documents.tabs(),
            groups: documents.groups(),
            tabGroups: documents.tabGroups.read().groups,
            focused: documents.focusedGroupId(),
            states: [...documents.tabState.read()].map(([id, entry]) => ({
              id,
              value: entry.read()
            }))
          }),
        () => untrack(schedule),
        { defer: true }
      )
      return dispose
    })
  ]

  const background = () => {
    if (typeof document === 'undefined' || document.visibilityState === 'hidden')
      void storeNow().catch(fail)
  }
  const leaving = () => {
    if (state.now.name === 'recording')
      leavePlaces(keyOf(state.now.session.project), documents.tabState.openPlaces())
    background()
  }
  function dispose() {
    if (state.now.name === 'stopped') return
    state.set({ name: 'stopped' })
    clearTimeout(timer)
    for (const stop of stopFollowing) stop()
    void store.dispose?.().catch(fail)
  }
  if (getOwner()) {
    onSettled(() => {
      // Capture before the entry point disposes this owner and its editors.
      if (typeof window !== 'undefined') window.addEventListener('pagehide', leaving, true)
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', background)
    })
    onCleanup(() => {
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', leaving, true)
      if (typeof document !== 'undefined')
        document.removeEventListener('visibilitychange', background)
      // Owner disposal does not await async cleanup. Child editors revoke their services
      // and resources immediately, so a checkpoint here could store
      // a partially disposed workspace. Preserve the last checkpoint.
      dispose()
    })
  }
  return {
    ready: () => state.value.name === 'recording',
    error: () => error.value,
    busy: () => busy.value,
    retainedPaths,
    conflictPaths: conflicts.paths,
    conflictChoices: conflicts.choices,
    open,
    prefetch,
    checkpoint,
    storeNow,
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

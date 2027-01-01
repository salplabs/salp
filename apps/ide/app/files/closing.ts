import { createMemo, onCleanup, onSettled, type Accessor } from '@solidjs/signals'
import type { IdeDocuments } from '~/files/useIdeDocuments'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import type { useWorkspaceRecovery } from '~/project/useWorkspaceRecovery'
import { Cell } from '~/utils/cell'
import type { NotificationSink } from '~/utils/notifications'
import type { ProjectLifetime } from '~/utils/projectOperation'
import { describeError, reportSave } from '~/utils/reportSave'
import type { UnsavedScope } from '~/workbench/editor/unsavedWork'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { AnyEditorResource } from '~/workbench/resources/editorResources'

/** Tabs that close together, by ID. It stays the same object until they are closed or kept. */
type Batch = readonly string[]

/** What the dialog asks. */
export type UnsavedQuestion = {
  readonly title: string
  readonly description: string
  readonly allowSave: boolean
  /** The tabs, if it asks about closing some. */
  readonly batch?: Batch
  /** The unsaved files of these tabs. */
  readonly files: readonly string[]
  /** The titles of tabs whose panes have input that no file has. It can't be saved. */
  readonly drafts: readonly string[]
}

export type UnsavedAnswer = 'save' | 'discard' | 'cancel'

/** What to ask about, and how to carry out the answer. */
type Request = Pick<UnsavedQuestion, 'title' | 'allowSave' | 'batch'> & {
  /** Missing for tabs, where the question counts the files. */
  readonly description?: string
  readonly scope: UnsavedScope
  /** Whether the panes may still have edits for their files. */
  readonly isTyping?: boolean
  /** Returns false if it failed, and tells the user. */
  save(undecided: () => readonly AnyEditorResource[]): Promise<boolean>
  /** Returns false if the files still have the edits. */
  discard(edits: DiscardedEdits): Promise<boolean>
  /** Runs when everything is decided, before the dialog goes away. */
  finish?(): Promise<void>
}

/**
 * ```
 * idle → asking ⇄ applying → idle
 * ```
 * `applying` saves or discards, and then asks again about what is still undecided. Cancelling leads
 * to `idle`. So does the end of the project if tabs would close, from everywhere. There is only one
 * question at a time: tabs wait for their turn, and other commands are cancelled.
 */
type State =
  | { readonly name: 'idle'; readonly request?: undefined; readonly question?: undefined }
  | {
      readonly name: 'asking'
      readonly request: Request
      readonly question: UnsavedQuestion
      reply(answer: UnsavedAnswer): void
    }
  | { readonly name: 'applying'; readonly request: Request; readonly question: UnsavedQuestion }

/** What the user gave up, or null if everything was saved. */
type Decision = { readonly discarded: DiscardedEdits | null }

/** Gets the edits that the user chose to discard. */
type GuardedAction = (discarded?: DiscardedEdits) => void | Promise<void>

export type ClosingOptions = {
  lifetime: Pick<ProjectLifetime, 'onEnd'>
  workspace: Pick<
    ReturnType<typeof useProjectWorkspace>,
    'projectNow' | 'onFolderMissing' | 'onReplace'
  >
  documents: IdeDocuments
  editor: Accessor<Pick<
    EditorCommands,
    | 'captureRevert'
    | 'closeFile'
    | 'flushTab'
    | 'formatForSave'
    | 'hasUnfinishedEditsNow'
    | 'inputsNow'
    | 'saveAll'
  > | null>
  recovery: Pick<
    ReturnType<typeof useWorkspaceRecovery>,
    'checkpoint' | 'discard' | 'resumeDiscarded' | 'storeNow'
  >
  /** Waits until the project has all edits. */
  flushOverlays(): Promise<void>
  toast: NotificationSink
}

/** The open dialog, or null. */
function dialogOf(state: State) {
  if (state.name === 'idle') return null
  const { request, question } = state
  const isBusy = state.name === 'applying'
  // Only the dialog about tabs stays open, so that the user can try again if it fails.
  if (isBusy && !request.batch) return null
  return { ...question, isBusy, id: request.batch ?? question }
}

const SAVE_FIRST = 'You have unsaved changes. Save them before continuing?'

/**
 * Asks before unsaved work is lost: when tabs, the project or the app close, and when files are
 * deleted or reverted.
 */
export function createClosing(options: ClosingOptions) {
  const { documents, workspace, editor, recovery, toast } = options
  const { unsavedWork } = documents
  const state = new Cell<State>({ name: 'idle' })
  /** Resolves when the last answer was carried out, even if another question follows. */
  let applied = Promise.withResolvers<void>()
  /** Tabs to close later, and those that close now. */
  let waiting: Batch[] = []
  let current: Batch | null = null
  /** What the user gave up for the commands that run now. Edits made since then aren't in it. */
  let givenUp: DiscardedEdits | null = null
  /** How many run. A second project can be chosen while one loads. */
  let running = 0

  function setState(next: State): void {
    state.set(next)
    if (next.name !== 'applying') applied.resolve()
  }

  function fail(title: string, error: unknown): void {
    toast.add({ title, description: describeError(error), color: 'error' })
  }

  /** The input of panes that no file has, by tab ID. */
  function draftsNow(scope: UnsavedScope): ReadonlyMap<string, string> {
    const inputs = editor()?.inputsNow() ?? new Map<string, string>()
    if (scope === 'everything') return inputs
    const tabIds = 'tabs' in scope ? scope.tabs : []
    return new Map([...inputs].filter(([id]) => tabIds.includes(id)))
  }

  /** What the user hasn't decided about yet. */
  function undecidedNow(scope: UnsavedScope, discarded: DiscardedEdits | null) {
    const files = unsavedWork.filesNow(scope).filter(file => !discarded?.includes(file))
    const drafts = [...draftsNow(scope)].filter(draft => !discarded?.includesInput(...draft))
    return { files, isEmpty: !files.length && !drafts.length }
  }

  const hasUnfinishedEditsNow = () => editor()?.hasUnfinishedEditsNow() ?? false
  const isDirtyNow = () => hasUnfinishedEditsNow() || unsavedWork.filesNow('everything').length > 0

  /** Passes the edits of all panes on to their files. */
  async function flushEdits(): Promise<void> {
    const tabs = documents.groupStore.listTabs()
    await Promise.all(tabs.map(tab => editor()?.flushTab(tab.id)))
    await documents.controller.flush()
  }

  /** The same, if there are any. Returns false if one fails, and tells the user. */
  async function finishEdits(): Promise<boolean> {
    try {
      if (hasUnfinishedEditsNow()) await flushEdits()
      return true
    } catch (error) {
      fail('Could not finish pending edits', error)
      return false
    }
  }

  function questionOf(request: Request, mustAsk: boolean): UnsavedQuestion {
    const { title, scope, batch } = request
    const allowSave = request.allowSave && (mustAsk || unsavedWork.filesNow(scope).length > 0)
    const isDraft = request.allowSave && !allowSave
    const lost = batch ? unsavedWork.lostPathsNow(batch) : []
    // After a failure, the dialog keeps its files if it can't tell which one failed.
    const files = lost.length || !mustAsk ? lost : (state.now.question?.files ?? [])
    const count = `${files.length} unsaved file${files.length === 1 ? '' : 's'}`
    return {
      title,
      description: isDraft
        ? 'What you entered is not in a file yet and will be lost.'
        : (request.description ?? `Do you want to save ${count}?`),
      allowSave,
      batch,
      files,
      drafts: batch
        ? [...draftsNow(scope).keys()].map(id => documents.groupStore.getTab(id)!.title)
        : []
    }
  }

  /** Asks until the user has decided about everything. Returns null if something has to stay. */
  async function decide(
    request: Request,
    discarded: DiscardedEdits | null = null
  ): Promise<Decision | null> {
    const { scope, batch } = request
    const undecided = () => undecidedNow(scope, discarded)
    /** If an answer fails, it needs another one, even if nothing is unsaved any more. */
    let mustAsk = request.isTyping ?? false
    if (state.now.name !== 'idle') return mustAsk || !undecided().isEmpty ? null : { discarded }
    try {
      while (mustAsk || !undecided().isEmpty) {
        const question = questionOf(request, mustAsk)
        const { promise, resolve: reply } = Promise.withResolvers<UnsavedAnswer>()
        setState({ name: 'asking', request, question, reply })
        const choice = await promise
        if (choice === 'cancel') return null
        if (choice === 'save') {
          mustAsk = !(await request.save(() => undecided().files))
          if (!batch && (mustAsk || undecided().files.length)) return null
        } else {
          const edits = new DiscardedEdits(unsavedWork.filesNow(scope), draftsNow(scope))
          mustAsk = !(await request.discard(edits))
          discarded = mustAsk ? null : edits
        }
        if (state.now.request !== request) return null
      }
      await request.finish?.()
      return { discarded }
    } finally {
      if (state.now.request === request) setState({ name: 'idle' })
      void closeWaiting()
    }
  }

  /** Resolves when the answer was carried out. Only the first one counts. */
  function answer(choice: UnsavedAnswer): Promise<void> | void {
    const { now } = state
    if (now.name !== 'asking') return
    if (choice === 'cancel') return now.request.batch ? keepTabs() : cancel()
    applied = Promise.withResolvers()
    setState({ name: 'applying', request: now.request, question: now.question })
    now.reply(choice)
    return applied.promise
  }

  function cancel(): void {
    const { now } = state
    setState({ name: 'idle' })
    if (now.name === 'asking') now.reply('cancel')
  }

  // Tabs

  function request(tabIds: Iterable<string>): void {
    waiting.push([...new Set(tabIds)])
    void closeWaiting()
  }

  async function closeWaiting(): Promise<void> {
    while (!current && state.now.name === 'idle' && waiting.length) {
      const batch = waiting.shift()!.filter(id => documents.groupStore.getTab(id))
      current = batch
      try {
        await closeBatch(batch)
      } catch (error) {
        if (current === batch) fail('Could not close files', error)
      }
      // The project ended, and the next one has its own tabs to close.
      if (current !== batch) return
      current = null
    }
  }

  /** Closes the tabs, and asks first if that loses something. */
  async function closeBatch(batch: Batch): Promise<void> {
    const scope = { tabs: batch }
    const isCurrent = () => current === batch
    /** Returns false if it fails. Tells the user, unless the project ended. */
    async function attempt(failure: string, work: () => Promise<boolean>): Promise<boolean> {
      try {
        return await work()
      } catch (error) {
        if (isCurrent()) fail(failure, error)
        return false
      }
    }
    async function flushTabs(): Promise<boolean> {
      for (const id of batch) {
        await editor()?.flushTab(id)
        if (!isCurrent()) return false
      }
      return true
    }
    // All of them first, because an edit in one tab can change the file of another one.
    if (!(await flushTabs())) return
    if (undecidedNow(scope, null).isEmpty) return closeTabs(batch)
    if (state.now.name !== 'idle') {
      // Another command asked while the tabs finished. They are next.
      waiting.unshift(batch)
      return
    }
    await decide({
      title: 'Unsaved changes',
      allowSave: true,
      batch,
      scope,
      save: () =>
        attempt('Save failed', async () => {
          if (!(await flushTabs())) return false
          // As with File > Save.
          for (const path of unsavedWork.lostPathsNow(batch)) {
            await editor()?.formatForSave(path)
            if (!isCurrent()) return false
          }
          await unsavedWork.saveTabs(batch)
          if (isCurrent()) await options.flushOverlays()
          return true
        }),
      discard: edits =>
        attempt('Could not discard changes', async () => {
          // The dialog then lists the newer edits, too.
          if (!(await flushTabs()) || !undecidedNow(scope, edits).isEmpty) return false
          let isDiscarded = false
          await documents.controller.discardDirty({
            async revert() {
              isDiscarded = await unsavedWork.discardTabs(batch)
            }
          })
          if (isDiscarded && isCurrent()) await options.flushOverlays()
          return isDiscarded
        }),
      // No tab closes before all of them are saved or discarded.
      async finish() {
        await closeTabs(batch)
        if (isCurrent()) await recovery.checkpoint()
      }
    })
  }

  async function closeTabs(batch: Batch): Promise<void> {
    // Closing all tabs of a group must not change the tabs it is saved with.
    const endClose = documents.tabGroups.beginClose(batch)
    try {
      const open = new Set(batch)
      while (open.size && current === batch) {
        // The visible tab of a pane closes last, so that no other tab of the batch is shown.
        const shown = new Set(documents.groupStore.listGroups().map(group => group.activeTabId))
        const [first] = open
        const id = [...open].find(other => !shown.has(other)) ?? first!
        open.delete(id)
        const commands = editor()
        if (commands) await commands.closeFile(id)
        else documents.closeTab(id)
      }
    } finally {
      endClose()
    }
  }

  /** Keeps all tabs that would close. */
  function keepTabs(): void {
    waiting = []
    current = null
    if (state.now.request?.batch) cancel()
  }
  // Before the command that ends the project returns.
  onCleanup(options.lifetime.onEnd(keepTabs))

  // Files and the project

  /** Returns whether everything was saved. */
  const saveAll = () => reportSave(toast, () => editor()?.saveAll())

  /** Returns whether these files were saved. */
  const saveFiles = (files: () => readonly AnyEditorResource[]) =>
    reportSave(toast, async () => {
      for (const path of files().flatMap(file => file.sourcePaths ?? []))
        await editor()?.formatForSave(path)
      await documents.resources.save(files())
    })

  /** `undecided` is everything except what the user gave up. */
  const saveUndecided = (undecided: () => readonly AnyEditorResource[]) =>
    undecided().length === unsavedWork.filesNow('everything').length
      ? saveAll()
      : saveFiles(undecided)

  /** For autosave. */
  async function saveAllDirty(): Promise<void> {
    if (state.now.name === 'applying' || !isDirtyNow()) return
    await saveUndecided(() => undecidedNow('everything', givenUp).files)
  }

  /** Asks about everything. The project keeps its recovery copy unless the user agrees. */
  async function decideAll(
    request: Pick<Request, 'title' | 'description' | 'allowSave' | 'isTyping'>,
    discarded?: DiscardedEdits | null
  ): Promise<Decision | null> {
    let decision: Decision | null = null
    let hasDiscarded = false
    try {
      decision = await decide(
        {
          ...request,
          scope: 'everything',
          async save(undecided) {
            const isSaved = await saveUndecided(undecided)
            return (await finishEdits()) && isSaved
          },
          async discard(edits) {
            hasDiscarded = true
            await recovery.discard(edits)
            await finishEdits()
            return true
          }
        },
        discarded
      )
      return decision
    } finally {
      // The user can discard and then cancel, if there were newer edits. Discarding can also fail.
      if (!decision && hasDiscarded) await recovery.resumeDiscarded()
    }
  }

  /** Runs `action`, and asks first if there are unsaved changes. Returns whether it ran. */
  async function withDirtyGuard(
    action: GuardedAction,
    title = 'Unsaved changes',
    description = SAVE_FIRST,
    allowSave = true
  ): Promise<boolean> {
    // Browser file pickers only open shortly after a click, so wait only if edits are pending.
    if (hasUnfinishedEditsNow() && !(await finishEdits())) return false
    let discarded: DiscardedEdits | null = null
    if (!undecidedNow('everything', null).isEmpty) {
      const decision = await decideAll({ title, description, allowSave })
      if (!decision) return false
      discarded = decision.discarded
      // Otherwise the copy from before the save comes back when the project opens again.
      if (!discarded) await recovery.storeNow()
    }
    const project = documents.controller.captureOperation(() => workspace.projectNow() !== null)
    givenUp = discarded
    running++
    try {
      await (discarded ? action(discarded) : action())
    } finally {
      if (--running === 0) {
        const hasGivenUp = discarded !== null || givenUp !== null
        givenUp = null
        if (hasGivenUp && project.isCurrent() && isDirtyNow()) await recovery.resumeDiscarded()
      }
    }
    return true
  }

  /** The same for some files. It saves no others, and their recovery copies stay. */
  async function guardFiles(
    request: Pick<Request, 'title' | 'description' | 'allowSave' | 'scope'>,
    action: GuardedAction
  ): Promise<boolean> {
    if (hasUnfinishedEditsNow() && !(await finishEdits())) return false
    const decision = await decide({ ...request, save: saveFiles, discard: async () => true })
    if (!decision) return false
    await (decision.discarded ? action(decision.discarded) : action())
    return true
  }

  /** `paths` are files or folders. */
  const withFileGuard = (
    paths: readonly string[],
    action: GuardedAction,
    title: string,
    description: string
  ) => guardFiles({ title, description, allowSave: true, scope: { paths } }, action)

  /** Reverts the tab that is active now, even if another one is shown when the answer arrives. */
  async function revertActive(): Promise<void> {
    const tab = editor()?.captureRevert()
    if (!tab) return
    const request = {
      title: 'Revert changes',
      description: 'Discard unsaved changes in the active editor? This cannot be undone.',
      allowSave: false,
      scope: { editedBy: tab.id }
    }
    let isReverted = false
    const revert: GuardedAction = async discarded => {
      isReverted = await tab.revert(discarded)
    }
    // Again if the pane had an edit that the question didn't include.
    while (!isReverted) if (!(await guardFiles(request, revert))) return
  }

  /**
   * Asks before the app quits or restarts. With `flushLast`, the panes keep their edits until the
   * user has agreed, and it asks again if there were more.
   */
  async function confirmLeave(
    title: string,
    description: string,
    flushLast = false
  ): Promise<boolean> {
    givenUp = null
    do {
      const isTyping = flushLast && hasUnfinishedEditsNow()
      const decision = await decideAll({ title, description, allowSave: true, isTyping }, givenUp)
      if (!decision) return false
      givenUp = decision.discarded
      if (!givenUp) await recovery.storeNow()
      if (flushLast || hasUnfinishedEditsNow()) await flushEdits()
    } while (!undecidedNow('everything', givenUp).isEmpty)
    return true
  }

  // Saving would recreate the deleted folder, so offer only discard or keep editing.
  workspace.onFolderMissing(close =>
    withDirtyGuard(
      close,
      'Project folder missing',
      'The project folder was moved or deleted. Close the project and discard unsaved changes?',
      false
    )
  )

  // The next project is ready. The current one could be edited while it loaded. What the user gave
  // up before doesn't count.
  workspace.onReplace(async () => {
    if (hasUnfinishedEditsNow() && !(await finishEdits())) return false
    do {
      const decision = await decideAll(
        {
          title: 'Unsaved changes',
          description:
            'You changed files while the other project was loading. Save them before continuing?',
          allowSave: true
        },
        givenUp
      )
      if (!decision) return false
      givenUp = decision.discarded
      // This takes a moment, and the user can edit meanwhile.
      await recovery.storeNow()
      if (hasUnfinishedEditsNow() && !(await finishEdits())) return false
    } while (!undecidedNow('everything', givenUp).isEmpty)
    return true
  })

  function onBeforeUnload(event: BeforeUnloadEvent): void {
    if (!isDirtyNow()) return
    event.preventDefault()
    event.returnValue = ''
  }
  if (typeof window !== 'undefined')
    onSettled(() => {
      window.addEventListener('beforeunload', onBeforeUnload)
      return () => window.removeEventListener('beforeunload', onBeforeUnload)
    })

  return {
    request,
    withDirtyGuard,
    withFileGuard,
    revertActive,
    confirmLeave,
    flushEdits,
    saveAll,
    saveAllDirty,
    question: createMemo(() => dialogOf(state.value)),
    questionNow: () => dialogOf(state.now),
    answer
  }
}

export type Closing = ReturnType<typeof createClosing>

import { revisionNow } from '@salplabs/ide-core/workspace'
import type { ConfirmProjectChange } from '~/project/activeProject'
import { createMemo, onCleanup, onSettled } from '@solidjs/signals'
import type { IdeDocuments } from './useIdeDocuments'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import type { useWorkspaceRecovery } from '~/workbench/recovery/useWorkspaceRecovery'
import { Cell } from '~/shared/cell'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { ProjectLifetime } from '~/project/projectOperation'
import { describeError, reportSave } from './reportSave'
import type { UnsavedScope } from '~/workbench/recovery/unsavedWork'
import type { EditorFiles } from './editorFiles'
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
      readonly decision: Decision
      readonly request: Request
      readonly question: UnsavedQuestion
      reply(answer: UnsavedAnswer): void
    }
  | { readonly name: 'applying'; readonly request: Request; readonly question: UnsavedQuestion }

/** What the user gave up, or null if everything was saved. */
type Decision = { discarded: DiscardedEdits | null; released?: boolean }

/** Gets the edits that the user chose to discard. */
type GuardedAction = (discarded?: DiscardedEdits) => void | Promise<void>

export type ClosingOptions = {
  lifetime: Pick<ProjectLifetime, 'onEnd'>
  workspace: Pick<ReturnType<typeof useProjectWorkspace>, 'setClosing'>
  documents: IdeDocuments
  editor: Pick<
    EditorFiles,
    | 'captureRevert'
    | 'closeFile'
    | 'flushTab'
    | 'formatForSave'
    | 'hasUnfinishedEditsNow'
    | 'inputsNow'
    | 'saveAll'
  >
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
  // Autosave skips edits that a command is about to discard. Consent belongs to that command alone.
  const exclusions = new Set<Decision>()

  function setState(next: State): void {
    state.set(next)
    if (next.name !== 'applying') applied.resolve()
  }

  function fail(title: string, error: unknown): void {
    toast.add({ title, description: describeError(error), color: 'error' })
  }

  /** The input of panes that no file has, by tab ID. */
  function draftsNow(scope: UnsavedScope): ReadonlyMap<string, string> {
    const inputs = editor.inputsNow()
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

  const hasUnfinishedEditsNow = () => editor.hasUnfinishedEditsNow()
  const isDirtyNow = () => hasUnfinishedEditsNow() || unsavedWork.filesNow('everything').length > 0

  /** Passes the edits of all panes on to their files. */
  async function flushPanes(): Promise<void> {
    const tabs = documents.groupStore.listTabs()
    await Promise.all(tabs.map(tab => editor.flushTab(tab.id)))
  }

  async function flushEdits() {
    await flushPanes()
    await documents.controller.flush()
  }

  /** The same, if there are any. Returns false if one fails, and tells the user. */
  async function finishEdits(
    when: 'pending' | 'beforePicker' | 'final' = 'pending'
  ): Promise<boolean> {
    try {
      const pending = hasUnfinishedEditsNow()
      if (pending) await flushPanes()
      // A clean tab can finish loading while its pane settles. The final
      // check always waits for writes, even when no editor has pending work.
      if (when === 'final' || (pending && (when !== 'beforePicker' || isDirtyNow())))
        await documents.controller.flush()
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
    decision: Decision = { discarded: null }
  ): Promise<Decision | null> {
    const { scope, batch } = request
    const undecided = () => undecidedNow(scope, decision.discarded)
    /** If an answer fails, it needs another one, even if nothing is unsaved any more. */
    let mustAsk = request.isTyping ?? false
    if (state.now.name !== 'idle') return mustAsk || !undecided().isEmpty ? null : decision
    try {
      while (mustAsk || !undecided().isEmpty) {
        const question = questionOf(request, mustAsk)
        const { promise, resolve: reply } = Promise.withResolvers<UnsavedAnswer>()
        setState({ name: 'asking', request, decision, question, reply })
        const choice = await promise
        if (choice === 'cancel' || decision.released) return null
        if (choice === 'save') {
          mustAsk = !(await request.save(() => undecided().files))
          if (!batch && (mustAsk || undecided().files.length)) return null
        } else {
          const inputs = draftsNow(scope)
          let edits = new DiscardedEdits(unsavedWork.filesNow(scope), inputs)
          if (request.isTyping && inputs.size) {
            // Restart asks before flushing. Include the revision handed over by each
            // pending pane, but leave other files and subsequent edits undecided.
            const revisions = new Map(
              documents.resources.list().map(file => [file, revisionNow(file)])
            )
            if (!(await finishEdits()) || decision.released) return null
            const remaining = draftsNow(scope)
            const approved = unsavedWork.filesNow(scope).filter(file => edits.includes(file))
            for (const editedBy of inputs.keys()) {
              if (remaining.has(editedBy)) continue
              for (const file of unsavedWork.filesNow({ editedBy })) {
                const before = revisions.get(file)
                if (before !== undefined && revisionNow(file) === before + 1) approved.push(file)
              }
            }
            edits = new DiscardedEdits(approved, inputs)
          }
          decision.discarded = edits
          mustAsk = !(await request.discard(edits))
          if (!batch && mustAsk) return null
          if (mustAsk) decision.discarded = null
        }
        if (state.now.request !== request || decision.released) return null
      }
      await request.finish?.()
      return decision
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
        await editor.flushTab(id)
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
            await editor.formatForSave(path)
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
        await editor.closeFile(id)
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
  onCleanup(
    options.lifetime.onEnd(() => {
      exclusions.clear()
      keepTabs()
    })
  )

  // Files and the project

  /** Returns whether everything was saved. */
  const saveAll = () => reportSave(toast, editor.saveAll)

  /** Returns whether these files were saved. */
  const saveFiles = (files: () => readonly AnyEditorResource[]) =>
    reportSave(toast, async () => {
      for (const path of files().flatMap(file => file.sourcePaths ?? []))
        await editor.formatForSave(path)
      await documents.resources.save(files())
    })

  /** `undecided` is everything except what the user gave up. */
  const saveUndecided = (undecided: () => readonly AnyEditorResource[]) =>
    undecided().length === unsavedWork.filesNow('everything').length
      ? saveAll()
      : saveFiles(undecided)

  /** Nothing is unsaved by then, so a full disk or blocked storage doesn't keep the user here. */
  async function storeBeforeLeaving(): Promise<void> {
    try {
      await recovery.storeNow()
    } catch (error) {
      fail('Could not store workspace recovery', error)
    }
  }

  /** For autosave. */
  async function saveAllDirty(): Promise<void> {
    if (state.now.name === 'applying' || !isDirtyNow()) return
    await saveUndecided(() => {
      const files = unsavedWork.filesNow('everything')
      if (!exclusions.size) return files
      const pending = [...exclusions]
      return files.filter(file => !pending.some(answer => answer.discarded?.includes(file)))
    })
  }

  /** One command owns its answers until it leaves the project or gives up. */
  function createDecision() {
    const { signal } = documents.controller
    const answer: Decision = { discarded: null }
    const ended = () => signal.aborted || answer.released
    const readyNow = () => undecidedNow('everything', answer.discarded).isEmpty

    async function ask(request: Pick<Request, 'title' | 'description' | 'allowSave' | 'isTyping'>) {
      if (ended()) return false
      const decision = await decide(
        {
          ...request,
          scope: 'everything',
          async save(undecided) {
            const saved = await saveUndecided(undecided)
            return (await finishEdits()) && saved
          },
          async discard(edits) {
            exclusions.add(answer)
            try {
              await recovery.discard(edits)
            } catch (error) {
              fail('Could not discard changes', error)
              throw error
            }
            return finishEdits()
          }
        },
        answer
      )
      return !!decision && !ended()
    }

    async function release() {
      answer.released = true
      if (state.now.name === 'asking' && state.now.decision === answer) cancel()
      if (!exclusions.delete(answer)) return
      if (!signal.aborted && !exclusions.size && isDirtyNow()) {
        try {
          await recovery.resumeDiscarded()
        } catch (error) {
          fail('Could not store workspace recovery', error)
        }
      }
    }

    async function before(typing: boolean, title: string, description: string, allowSave: boolean) {
      if (typing && !(await finishEdits('beforePicker'))) return false
      if (ended()) return false
      if (readyNow()) return true
      if (!(await ask({ title, description, allowSave }))) return false
      if (!answer.discarded) await storeBeforeLeaving()
      return true
    }

    const confirm: ConfirmProjectChange = async (target, commit) => {
      const question =
        target === 'missing'
          ? {
              title: 'Project folder missing',
              description:
                'The project folder was moved or deleted. Close the project and discard unsaved changes?',
              allowSave: false
            }
          : {
              title: 'Unsaved changes',
              description:
                target === 'catalog'
                  ? SAVE_FIRST
                  : 'You changed files while the other project was loading. Save them before continuing?',
              allowSave: true
            }
      do {
        if (hasUnfinishedEditsNow() && !(await finishEdits())) return false
        if (!(await ask(question))) return false
        // Nothing can be written to a folder that is gone.
        if (target !== 'missing') {
          await storeBeforeLeaving()
          if (ended() || !(await finishEdits('final')) || ended()) return false
        }
      } while (!readyNow())
      // Retirement starts before another edit can arrive.
      return commit()
    }

    return {
      get discarded() {
        return answer.discarded
      },
      ask,
      // A clean browser picker must still open in the click handler.
      before(
        title = 'Unsaved changes',
        description = SAVE_FIRST,
        allowSave = true
      ): true | Promise<boolean> {
        const typing = hasUnfinishedEditsNow()
        return typing || !readyNow() ? before(typing, title, description, allowSave) : true
      },
      confirm,
      readyNow,
      release,
      signal
    }
  }

  workspace.setClosing({
    async guard(intent, signal, select) {
      let decision = createDecision()
      // Supersession releases discarded work even if a picker or load never returns.
      let cancelled: Promise<void> | undefined
      const cancel = () => {
        cancelled = decision.release()
      }
      signal.addEventListener('abort', cancel)
      try {
        if (intent === 'open') {
          const allowed = decision.before()
          if (allowed !== true && !(await allowed)) return false
        }
        if (signal.aborted) return false
        return await select(async (target, commit) => {
          // A different activation needs its own decision for loose files.
          if (decision.signal !== documents.controller.signal) {
            await decision.release()
            if (signal.aborted) return false
            decision = createDecision()
          }
          return decision.confirm(target, commit)
        })
      } finally {
        signal.removeEventListener('abort', cancel)
        await (cancelled ?? decision.release())
      }
    },
    reportCleanup(error) {
      while (error instanceof AggregateError && error.errors.length === 1) error = error.errors[0]
      fail('Could not finish closing the previous workspace', error)
    }
  })

  async function withDirtyGuard(
    action: GuardedAction,
    title?: string,
    description?: string,
    allowSave?: boolean
  ): Promise<boolean> {
    const decision = createDecision()
    try {
      const allowed = decision.before(title, description, allowSave)
      if (allowed !== true && !(await allowed)) return false
      await (decision.discarded ? action(decision.discarded) : action())
      return true
    } finally {
      await decision.release()
    }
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
    const tab = editor.captureRevert()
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
    leave: () => Promise<boolean>,
    flushLast = false
  ): Promise<boolean> {
    const decision = createDecision()
    let leaving = false
    try {
      do {
        const isTyping = flushLast && hasUnfinishedEditsNow()
        if (!(await decision.ask({ title, description, allowSave: true, isTyping }))) return false
        if (!decision.discarded) await storeBeforeLeaving()
        if (flushLast || hasUnfinishedEditsNow()) await flushEdits()
      } while (!decision.readyNow())
      leaving = await leave()
      return leaving
    } finally {
      if (!leaving) await decision.release()
    }
  }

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

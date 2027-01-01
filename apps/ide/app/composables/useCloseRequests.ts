import { createMemo, onCleanup, type Accessor } from '@solidjs/signals'
import { Cell } from '~/utils/cell'
import type { ProjectLifetime } from '~/utils/projectOperation'
import { describeError } from '~/utils/reportSave'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { IdeDocuments } from './useIdeDocuments'
import { useToast } from './useToast'

/** Tabs that close together, by ID. It stays the same object until they are closed or kept. */
type Batch = readonly string[]
/** The unsaved files that closing the tabs would lose. */
type Question = { readonly batch: Batch; readonly files: readonly string[] }

/**
 * ```
 * idle → checking → asking ⇄ applying → idle
 * ```
 * A batch without unsaved changes closes while `checking`, and the next one follows. `applying`
 * saves or discards, and asks again if that fails. Cancelling leads to `idle`, except while
 * `applying`. So does the end of the project, from everywhere.
 */
type State =
  | { readonly name: 'idle'; readonly batch?: undefined }
  | { readonly name: 'checking'; readonly batch: Batch }
  | ({ readonly name: 'asking' | 'applying' } & Question)

export type CloseAnswer = 'save' | 'discard' | 'cancel'

export type CloseRequestsOptions = {
  lifetime: Pick<ProjectLifetime, 'onEnd'>
  documents: IdeDocuments
  editor: Accessor<Pick<
    EditorCommands,
    'closeFile' | 'flushTab' | 'formatForSave' | 'saveTabs' | 'discardTabs'
  > | null>
  /** Waits until the project has all edits. */
  flushOverlays: () => Promise<void>
  /** Runs after tabs with unsaved changes were closed, before the dialog goes away. */
  afterAnswer?: () => Promise<void>
}

const questionIn = (state: State) =>
  state.name === 'asking' || state.name === 'applying' ? state : null

/** Closes tabs, and asks first if that loses unsaved changes. */
export function useCloseRequests(options: CloseRequestsOptions) {
  const { documents } = options
  const toast = useToast()
  const state = new Cell<State>({ name: 'idle' })
  let waiting: Batch[] = []

  const isHandling = (batch: Batch) => state.now.batch === batch
  const unsavedFiles = (batch: Batch) => documents.tabHost.dirtyCloseFiles(batch)

  function stop(): void {
    waiting = []
    state.set({ name: 'idle' })
  }
  // Before the command that ends the project returns.
  onCleanup(options.lifetime.onEnd(stop))

  function fail(title: string, error: unknown): void {
    toast.add({ title, description: describeError(error), color: 'error' })
  }

  async function closeTabs(batch: Batch, isCurrent: () => boolean): Promise<void> {
    // Closing all tabs of a group must not change the tabs it is saved with.
    const endClose = documents.tabGroups.beginClose(batch)
    try {
      const open = new Set(batch)
      while (open.size) {
        if (!isCurrent()) return
        // The visible tab of a pane closes last, so that no other tab of the batch is shown.
        const shown = new Set(documents.groupStore.listGroups().map(group => group.activeTabId))
        const [first] = open
        const id = [...open].find(other => !shown.has(other)) ?? first!
        open.delete(id)
        const editor = options.editor()
        if (editor) await editor.closeFile(id)
        else documents.closeTab(id)
      }
    } finally {
      endClose()
    }
  }

  /** Closes the tabs, or asks. */
  async function check(batch: Batch): Promise<void> {
    // All of them first, because an edit in one tab can change the file of another one.
    for (const id of batch) {
      await options.editor()?.flushTab(id)
      if (!isHandling(batch)) return
    }
    const files = unsavedFiles(batch)
    if (files.length) state.set({ name: 'asking', batch, files })
    else await closeTabs(batch, () => isHandling(batch))
  }

  async function checkNext(): Promise<void> {
    while (state.now.name === 'idle' && waiting.length) {
      const batch = waiting.shift()!.filter(id => documents.groupStore.getTab(id))
      if (!batch.length) continue
      state.set({ name: 'checking', batch })
      try {
        await check(batch)
      } catch (error) {
        if (isHandling(batch)) fail('Could not close files', error)
      }
      if (!isHandling(batch) || questionIn(state.now)) return
      state.set({ name: 'idle' })
    }
  }

  function request(tabIds: Iterable<string>): void {
    waiting.push([...new Set(tabIds)])
    void checkNext()
  }

  async function apply(answer: 'save' | 'discard'): Promise<void> {
    const question = state.now
    const editor = options.editor()
    if (question.name !== 'asking' || !editor) return
    const { batch } = question
    // Files that were opened without a project belong to the documents only.
    const { controller } = documents
    const operation = controller.captureOperation(() => documents.controller === controller)
    const isCurrent = () =>
      isHandling(batch) && operation.isCurrent() && options.editor() === editor

    const discarded =
      answer === 'discard' ? new DiscardedEdits(documents.unsavedWithinNow()) : undefined
    /** Whether the tabs have unsaved edits that the answer doesn't cover. */
    const hasUndecided = () => {
      const files = unsavedFiles(batch)
      if (!discarded) return files.length > 0
      return files
        .flatMap(path => documents.unsavedWithinNow(path))
        .some(resource => !discarded.includes(resource))
    }

    /** Returns false if the tabs have to stay. */
    const saveOrDiscard = async (): Promise<boolean> => {
      for (const id of batch) {
        await editor.flushTab(id)
        if (!isCurrent()) return false
      }
      if (discarded) {
        // The dialog stays open and lists the newer edits, too.
        if (hasUndecided()) return false
        if (!(await editor.discardTabs(batch)) || !isCurrent()) return false
      } else {
        // As with File > Save.
        for (const path of unsavedFiles(batch)) {
          await editor.formatForSave(path)
          if (!isCurrent()) return false
        }
        await editor.saveTabs(batch)
        if (!isCurrent()) return false
      }
      await options.flushOverlays()
      return isCurrent() && !hasUndecided()
    }

    state.set({ ...question, name: 'applying' })
    try {
      // No tab closes before all of them are saved or discarded.
      if (await saveOrDiscard()) {
        await closeTabs(batch, isCurrent)
        if (isCurrent()) await options.afterAnswer?.()
        if (isCurrent()) state.set({ name: 'idle' })
      }
    } catch (error) {
      if (isCurrent()) fail(answer === 'save' ? 'Save failed' : 'Could not discard changes', error)
    }
    if (isHandling(batch)) {
      const left = isCurrent() ? unsavedFiles(batch) : []
      state.set({ name: 'asking', batch, files: left.length ? left : question.files })
    }
    void checkNext()
  }

  function answer(choice: CloseAnswer): Promise<void> | void {
    if (choice !== 'cancel') return apply(choice)
    if (state.now.name !== 'applying') stop()
  }

  return {
    request,
    /** What the dialog asks, or null. */
    question: createMemo(() => questionIn(state.value)),
    questionNow: () => questionIn(state.now),
    answer
  }
}

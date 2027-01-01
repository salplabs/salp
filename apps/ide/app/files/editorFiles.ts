import { whenSettled } from '~/shared/settled'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { hasUnsavedResourceChangesNow } from '@salplabs/ide-core/workspace'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { isSourceDocumentTab } from '~/workbench/tabs/ideTabs'
import { isFormattableDocumentPath } from '~/language/client/documentPathKinds'
import { formatOnSaveEnabled } from '~/workbench/editor/formatOnSave'
import { isReadonlyTab } from '~/workbench/resources/resourceAccess'
import { flushResourceWork, hasRunningWorkNow } from '~/workbench/resources/resourcePendingWork'
import type { EditorDocuments } from '~/workbench/editor/useIdeWorkspace'
import type { IdeLanguageClient } from '~/language/client/ideLanguageClient'

export type EditorFiles = ReturnType<typeof createEditorFiles>
type SaveSettings = {
  documents: EditorDocuments
  lspClient: IdeLanguageClient | null
  toFileUri: ((path: string) => string | null) | null
  tabSize: number
  indentSpaces?: number | null
  formatOnSaveJson: boolean
  formatOnSaveJsonc: boolean
  formatOnSaveMcfunction: boolean
  formatOnSaveScript: boolean
}

export function createEditorFiles(props: SaveSettings) {
  const docs = props.documents
  const { tabHost } = docs
  const unsavedPaths = (documents: readonly DocumentResource[]) => [
    ...new Set(documents.flatMap(document => document.sourcePaths ?? []))
  ]

  function formatPolicyFor(path: string): boolean {
    return formatOnSaveEnabled(path, {
      json: props.formatOnSaveJson,
      jsonc: props.formatOnSaveJsonc,
      mcfunction: props.formatOnSaveMcfunction,
      script: props.formatOnSaveScript
    })
  }

  /**
   * Format a file no text editor holds, such as one a studio edits. It adds no
   * undo step, so undo in the studio still steps over whole edits.
   */
  async function formatResource(path: string, amend = true): Promise<boolean> {
    const resource = docs.getResource(path)
    if (!resource) return false
    const { formatText } = docs.resources.services
    return resource
      .edit(() => formatText(path, resource.snapshot().source), { amend })
      .catch(() => false)
  }

  /** Whether a file is formatted on save: as set, and always once a studio wrote it out anew. */
  function formatsOnSave(path: string): boolean {
    if (!isFormattableDocumentPath(path)) return false
    const resource = docs.getResource(path)
    return (
      formatPolicyFor(path) ||
      !!resource?.transactionEntries('undo').some(({ rewrites }) => rewrites.has(resource))
    )
  }

  async function formatForSave(path: string): Promise<boolean> {
    if (!formatsOnSave(path)) return false

    try {
      const { lspClient: client, indentSpaces } = props
      const resource = docs.getResource(path)
      const uri = props.toFileUri?.(path)
      const file = uri ? client?.documents.get(uri) : undefined
      // The server knows the text of open files already, and answers with an edit
      // that editors show and undo like any other.
      if (client && file && file.document === resource?.document)
        return await client.format(file, {
          tabSize: indentSpaces ?? props.tabSize,
          insertSpaces: indentSpaces != null
        })
      return await formatResource(path)
    } catch {
      // Formatting is best-effort and must never prevent the save itself.
      return false
    }
  }

  function canFormat() {
    const tab = docs.activeTab()
    return tab?.kind === 'file' && !isReadonlyTab(tab) && isFormattableDocumentPath(tab.path)
  }

  async function format(scope: 'auto' | 'document' = 'auto'): Promise<boolean> {
    const tab = docs.groupStore.getActiveTab()
    if (!tab || isReadonlyTab(tab)) return false
    const pane = tabHost.paneNow(tab.id)
    if (pane) return pane.format?.(scope) ?? false
    return (
      tab.kind === 'file' && isFormattableDocumentPath(tab.path) && formatResource(tab.path, false)
    )
  }

  async function saveActiveWithoutFormatting() {
    await saveActive({ format: false })
  }

  async function saveActive(options: { format?: boolean } = {}) {
    const activeTab = docs.groupStore.getActiveTab()
    if (!activeTab) return
    await tabHost.paneNow(activeTab.id)?.flush?.()
    const initialFile = isSourceDocumentTab(activeTab) ? docs.getResource(activeTab.path) : null
    if (options.format !== false) {
      // A studio settles its own edits before its files show them.
      if (!initialFile) await flushTab(activeTab.id)
      const paths = unsavedPaths(docs.tabHost.unsavedDocuments(activeTab.id))
      if (initialFile) await formatForSave(initialFile.path)
      // Even one a text editor shows too: its own format would add an undo step.
      for (const path of paths)
        if (!sameDocumentPath(path, initialFile?.path ?? '') && formatsOnSave(path))
          await formatResource(path)
    }
    if (await tabHost.save(activeTab.id)) return
    if (initialFile && docs.isDirtyNow(initialFile.path)) await docs.resources.save([initialFile])
  }

  /**
   * Reverts the tab that is active now, even if another one is shown by the time it runs. Reverts
   * nothing and returns false if the tab has unsaved edits that aren't in `discarded`.
   */
  function captureRevert() {
    const tab = docs.groupStore.getActiveTab()
    if (!tab) return null
    /** The pane that shows the tab, once it has followed the last switch. */
    const pane = async () => {
      await whenSettled()
      return tabHost.paneNow(tab.id)
    }
    const revert = async (discarded?: DiscardedEdits): Promise<boolean> => {
      let canRevert = false
      await docs.controller.discardDirty({
        async revert() {
          await (await pane())?.flush?.()
          const shown = await pane()
          const unsaved = docs.unsavedWork.filesNow({ editedBy: tab.id })
          canRevert = unsaved.every(resource => discarded?.includes(resource))
          if (!canRevert) return
          if (shown?.revert && !isReadonlyTab(tab)) await shown.revert()
          else await docs.tabHost.revert(tab.id)
        }
      })
      return canRevert
    }
    return { id: tab.id, revert }
  }

  function canRevertActive(): boolean {
    const activeTab = docs.activeTab()
    return activeTab ? docs.tabHost.isDirty(activeTab.id) : false
  }

  async function saveAll() {
    await docs.saveAll(async () => {
      for (const pane of [...tabHost.panesNow()]) await pane.flush?.()
      await docs.controller.flush()
      const unsaved = docs.resources
        .list()
        .filter(
          (resource): resource is DocumentResource =>
            resource.kind === 'document' && hasUnsavedResourceChangesNow(resource)
        )
      for (const path of unsavedPaths(unsaved)) await formatForSave(path)
    })
  }

  async function closeFile(tabId: string) {
    const tab = docs.tabs().find(entry => entry.id === tabId) ?? docs.groupStore.getTab(tabId)
    // Invalidate volatile editor sessions while the pane is still mounted. This
    // prevents a panel unmount hook from recreating a session just cleared by
    // useIdeWorkspace.closeTab().
    if (tab) tabHost.paneNow(tab.id)?.beforeClose?.()
    docs.closeTab(tabId)
    if (tab) await docs.tabHost.close(tab.id)
  }

  async function flushTab(tabId: string): Promise<void> {
    // A tab switch may have scheduled the old pane's unmount for this tick.
    // Let its close hook submit accepted edits before checking resource dirtiness.
    await whenSettled()
    const failures: unknown[] = []
    try {
      await tabHost.paneNow(tabId)?.flush?.()
    } catch (error) {
      failures.push(error)
    }
    const session = docs.tabHost.get(tabId)
    const settled = await Promise.allSettled((session?.resources ?? []).map(flushResourceWork))
    for (const result of settled) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not flush tab edits')
  }

  /** Whether a pane has input that its files don't have yet, or a file still reads or writes. */
  function hasUnfinishedEditsNow(): boolean {
    for (const pane of tabHost.panesNow()) if (pane.hasPendingEdits?.()) return true
    return docs.tabHost.resources.list().some(hasRunningWorkNow)
  }

  /** By tab ID, the input of panes that no file has, such as a draft in Create Feature. */
  function inputsNow(): ReadonlyMap<string, string> {
    const inputs = new Map<string, string>()
    for (const { id } of docs.groupStore.listTabs()) {
      const pane = tabHost.paneNow(id)
      if (pane?.hasPendingEdits?.()) inputs.set(id, pane.inputNow?.() ?? '')
    }
    return inputs
  }

  return {
    closeFile,
    format,
    canFormat,
    formatForSave,
    captureRevert,
    canRevertActive,
    saveActive,
    saveActiveWithoutFormatting,
    saveAll,
    flushTab,
    hasUnfinishedEditsNow,
    inputsNow
  }
}

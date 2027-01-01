import type { Accessor } from '@solidjs/signals'
import type { IdeDocuments } from '~/files/useIdeDocuments'
import { whenSettled } from '~/runtime/settled'
import type { EditorPlacement } from '~/shared/fileOpeners'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { tabGroupMemberPath } from '~/workbench/editor/tabs'
import type { ExplorerOpenOptions, OpenRequests } from './openRequests'

/** Decides in which group and tab a file shows, and keeps or moves the focus. */
export function createEditorPlacement(
  documents: IdeDocuments,
  requests: OpenRequests,
  editor: Accessor<{ focusEditor?: () => void } | null>
) {
  function placeEditor({ beside, split }: EditorPlacement) {
    if (beside) {
      if (!documents.createGroupBeside(beside.groupId, beside.side))
        documents.focusGroup(beside.groupId)
      return
    }
    if (!split) return
    const focusedId = documents.groupStore.getFocusedGroupId()
    const other = documents.groupStore.listGroups().find(group => group.id !== focusedId)
    if (other) documents.focusGroup(other.id)
    else documents.createGroupBeside(focusedId, 'after')
  }

  /**
   * Creates the session of the tab that shows now, unless its editor still has to load. The toolbar
   * and the pane then change once, along with the tab.
   */
  function startSession(): void {
    const tab = documents.groupStore.getActiveTab()
    if (!tab || !documents.tabHost.hasDefinition(tab.kind)) return
    try {
      documents.tabHost.acquire(tab)
    } catch {
      // The pane tries it again, and shows what is wrong.
    }
  }

  function placeRequestedEditor(
    openOptions: ExplorerOpenOptions,
    placement: EditorPlacement = {}
  ): void {
    // Background connected-file preparation must not hold pane focus while it awaits IO.
    if (openOptions.activate === false) return
    if (openOptions.targetGroupId) documents.focusGroup(openOptions.targetGroupId)
    else placeEditor(placement)
  }

  function admitRequestedEditor<T>(
    openOptions: ExplorerOpenOptions,
    admit: () => T,
    placement: EditorPlacement = {}
  ): T {
    const focused = documents.groupStore.getFocusedGroupId()
    if (openOptions.activate === false && openOptions.targetGroupId)
      documents.focusGroup(openOptions.targetGroupId)
    else placeRequestedEditor(openOptions, placement)
    try {
      const admitted = admit()
      if (openOptions.activate !== false) startSession()
      return admitted
    } finally {
      if (
        openOptions.activate === false &&
        documents.groupStore.getFocusedGroupId() !== focused &&
        documents.groupStore.getGroup(focused)
      )
        documents.focusGroup(focused)
    }
  }

  /** Opening an existing member activates its authored view and owning tab group without IO. */
  function activateExisting(
    path: string,
    openOptions: ExplorerOpenOptions,
    kind?: Parameters<typeof documents.tabGroups.activatePath>[1]
  ): string | null {
    if (
      openOptions.editorType ||
      openOptions.activate === false ||
      openOptions.reuseExisting === false ||
      openOptions.beside ||
      openOptions.targetGroupId
    )
      return null
    const id = documents.tabGroups.activatePath(
      path,
      kind ?? (openOptions.forceText ? 'file' : undefined)
    )
    if (!id) return null
    if (openOptions.preview === false) documents.pinTab(id)
    startSession()
    return id
  }

  async function focusExisting(
    id: string,
    isCurrent: () => boolean,
    openOptions: ExplorerOpenOptions
  ): Promise<string | null> {
    await whenSettled()
    if (!isCurrent()) return null
    if (!openOptions.preserveFocus && !requests.preservesFocus()) editor()?.focusEditor?.()
    return id
  }

  function openedTabId(path: string, openOptions: ExplorerOpenOptions): string | null {
    if (openOptions.activate === false) {
      const group = documents.groupStore.getGroup(
        openOptions.targetGroupId ?? documents.groupStore.getFocusedGroupId()
      )
      return (
        [...(group?.tabIds ?? [])].reverse().find(id => {
          const tab = documents.groupStore.getTab(id)
          return (
            tab &&
            documents.tabHost.representedPaths(tab).some(source => sameDocumentPath(source, path))
          )
        }) ?? null
      )
    }
    const tab = documents.groupStore.getActiveTab()
    return tab &&
      documents.tabHost.representedPaths(tab).some(source => sameDocumentPath(source, path))
      ? tab.id
      : null
  }

  /**
   * The documents for an opener that knows nothing of groups. Its tabs go where `openOptions` say,
   * and `onAdmitted` gets their IDs.
   */
  function documentsFor(
    openOptions: ExplorerOpenOptions,
    onAdmitted: (tabId: string) => void
  ): IdeDocuments {
    // Feature sources may attach after admission; the returned view is the
    // authoritative member, independent of lazy resource-path discovery.
    const admitted = <T extends { tab: { id: string } }>(result: T): T => {
      onAdmitted(result.tab.id)
      return result
    }
    const scoped = Object.create(documents) as typeof documents
    scoped.openEditorTab = (candidate, reuse, placement) => {
      activateExisting(tabGroupMemberPath(candidate), openOptions, candidate.kind)
      return admitted(
        admitRequestedEditor(openOptions, () =>
          documents.openEditorTab(candidate, reuse, {
            ...placement,
            preserveViewIdentity: true,
            activate: openOptions.activate ?? placement?.activate
          })
        )
      )
    }
    scoped.open = input =>
      admitted(
        admitRequestedEditor(openOptions, () =>
          documents.open({ ...input, activate: openOptions.activate ?? input.activate })
        )
      )
    scoped.openSourceEditor = (input, createTab) =>
      admitted(
        admitRequestedEditor(openOptions, () =>
          documents.openSourceEditor(
            { ...input, activate: openOptions.activate ?? input.activate },
            createTab
          )
        )
      )
    scoped.openMedia = input =>
      admitted(
        admitRequestedEditor(openOptions, () =>
          documents.openMedia({ ...input, activate: openOptions.activate ?? input.activate })
        )
      )
    return scoped
  }

  return {
    placeEditor,
    placeRequestedEditor,
    admitRequestedEditor,
    startSession,
    activateExisting,
    focusExisting,
    openedTabId,
    documentsFor
  }
}

export type EditorPlacements = ReturnType<typeof createEditorPlacement>

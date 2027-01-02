import { mapArray, onCleanup, runWithOwner } from '@solidjs/signals'
import {
  useSalpEditorWorkspace,
  type SalpEditorWorkspaceInput
} from '~/workbench/editor/useSalpEditorWorkspace'
import type { EditorGroupActions, EditorGroupInput } from '~/workbench/editor/groupInput'
import { createKeptStudios } from '~/workbench/editor/keptStudios'
import { createEditorGroup, type EditorWorkspace } from '~/workbench/editor/group'
import type { SourcePosition } from '~/workbench/editor/editorRegistry'
import type { Accessor, Setter } from '@solidjs/signals'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import type { useLanguageService } from '~/language/useLanguageService'
import type { useEditorPrefs } from '~/settings/useEditorPrefs'
import type { FooterHint } from '~/workbench/editorPanels/footerHints'
import type {
  EditorCommands,
  EditorWorkspaceActions
} from '~/workbench/editor/useSalpEditorWorkspace'

export type EditorWorkspaceDependencies = {
  readonly setEditor: Setter<EditorCommands | null>
  editor: {
    readonly documents: WorkspaceDocuments
    readonly prefs: Pick<ReturnType<typeof useEditorPrefs>, 'fontSize' | 'tabSize'> & {
      /** Spaces per level of the project's files; null for tabs. */
      readonly indentSpaces: Accessor<number | null>
    }
    readonly language: Pick<ReturnType<typeof useLanguageService>, 'client' | 'connection'>
    readonly toFileUri: Exclude<SalpEditorWorkspaceInput['toFileUri'], undefined>
    readonly requestClose: EditorWorkspaceActions['requestClose']
    readonly openPath: EditorWorkspaceActions['openPath']
    readonly selectTab?: (select: () => void, reason?: 'select' | 'focus') => void
    readonly preservesFocus?: () => boolean
    openSource(path: string, options?: { preview?: boolean; position?: SourcePosition }): unknown
    readonly openWith: EditorGroupActions['openWith']
    readonly revealPath: EditorGroupActions['revealPath']
  }
  command: {
    readonly resolveProjectFileIcon: NonNullable<SalpEditorWorkspaceInput['resolveFileIcon']>
  }
  status: {
    cursor: Parameters<EditorWorkspaceActions['updateCursor']>[0] | null
    setHints(hints: FooterHint[]): void
  }
}

/** Getter inputs retain one canonical controller while preferences and services change. */
export function createWorkbenchWorkspace(session: EditorWorkspaceDependencies): EditorWorkspace {
  const { editor, command, status, setEditor } = session
  const input = {
    documents: editor.documents,
    get fontSize() {
      return editor.prefs.fontSize()
    },
    get tabSize() {
      return editor.prefs.tabSize()
    },
    get indentSpaces() {
      return editor.prefs.indentSpaces()
    },
    get lspClient() {
      return editor.language.client()
    },
    get lspConnection() {
      return editor.language.connection()
    },
    get toFileUri() {
      return editor.toFileUri
    },
    resolveFileIcon: command.resolveProjectFileIcon
  } satisfies SalpEditorWorkspaceInput
  const api = useSalpEditorWorkspace(input, {
    requestClose: editor.requestClose,
    updateCursor: cursor => {
      status.cursor = cursor
    },
    openPath: editor.openPath,
    setHints: status.setHints
  })
  runWithOwner(null, () => setEditor(api.commands))
  onCleanup(() => {
    runWithOwner(null, () => setEditor(previous => (previous === api.commands ? null : previous)))
  })
  const keptStudios = createKeptStudios()
  const createGroup = (id: string) => {
    // Keep the departing group available to in-flight focus and navigation callbacks.
    let currentGroup = api.groups().find(group => group?.id === id)!
    const props = {
      editors: editor.documents.editors,
      store: editor.documents.groupStore,
      preservesFocus: () => editor.preservesFocus?.() ?? false,
      get group() {
        currentGroup = api.groups().find(group => group?.id === id) ?? currentGroup
        return currentGroup
      },
      get tabs() {
        return api.tabs()
      },
      get focused() {
        return api.focusedGroupId() === id
      },
      get fontSize() {
        return input.fontSize
      },
      get tabSize() {
        return input.tabSize
      },
      get indentSpaces() {
        return input.indentSpaces
      },
      get lspClient() {
        return input.lspClient
      },
      get lspConnection() {
        return input.lspConnection
      },
      get toFileUri() {
        return input.toFileUri
      },
      resolveFileIcon: input.resolveFileIcon,
      tabHost: api.tabHost,
      get canSplit() {
        return api.canSplitGroup(id)
      },
      canSplitTab: (tabId: string) => api.canSplitTab(tabId, id),
      get otherGroups() {
        return api.otherGroupsFor(id)
      }
    } satisfies EditorGroupInput
    const actions: EditorGroupActions = {
      focus: () => {
        const focus = () => api.onGroupFocus(id)
        if (editor.selectTab) editor.selectTab(focus, 'focus')
        else focus()
      },
      activateTab: tabId => {
        actions.selectTab(() => api.activateTab(id, tabId))
      },
      selectTab: select => (editor.selectTab ? editor.selectTab(select) : select()),
      pin: api.onPinTab,
      unpin: api.onUnpinTab,
      requestClose: tabId => api.requestClose([tabId]),
      requestCloseMany: api.requestClose,
      updateCursor: cursor => api.onCursor(cursor, id),
      splitRight: () => api.onSplitRight(id),
      moveTab: api.onMoveTab,
      groupTab: api.onGroupTab,
      splitTab: tabId => api.onSplitTab(tabId, id),
      openPath: payload => api.onOpenPath(id, payload),
      revealPath: editor.revealPath,
      openSource: (path, position) => {
        void editor.openSource(path, { preview: false, position })
      },
      openWith: editor.openWith,
      setHints: hints => api.onGroupFooterHintsChange(id, hints)
    }
    const group = createEditorGroup(props, actions, keptStudios)
    onCleanup(api.bindGroup(id, group.commands))
    return group.view
  }
  const groups = mapArray(() => api.groups().flatMap(group => group?.id ?? []), createGroup)
  return {
    groups,
    widths: api.splitSizeStyle,
    minSplitPercent: api.splits.minPercent,
    setLayout: api.splits.setLayout,
    resetWidths: api.splits.reset
  }
}

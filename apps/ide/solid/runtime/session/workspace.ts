import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import {
  createEffect,
  createMemo,
  mapArray,
  onCleanup,
  runWithOwner,
  untrack
} from '@solidjs/signals'
import { parseJsonc } from '@salplabs/ide-runtime/browser/shell'
import {
  useSalpEditorWorkspace,
  type SalpEditorWorkspaceInput
} from '~/workbench/editor/useSalpEditorWorkspace'
import {
  useSalpEditorGroup,
  type SalpEditorGroupInput,
  type EditorGroupActions
} from '~/workbench/editor/useSalpEditorGroup'
import { createGroupPanes } from '../editor/groupPanes'
import { createKeptStudios } from '../editor/keptStudios'
import { createEditorGroup, type EditorWorkspace } from '../editor/group'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { EditorWorkspaceDependencies } from '../serviceContracts'

/** Getter inputs retain one canonical controller while preferences and services change. */
export function createWorkbenchWorkspace(session: EditorWorkspaceDependencies): EditorWorkspace {
  const { editor, command, status, runtime, setEditor } = session
  const input = {
    readonly: false,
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
    get formatOnSaveJson() {
      return editor.idePrefs.formatOnSaveJson()
    },
    get formatOnSaveJsonc() {
      return editor.idePrefs.formatOnSaveJsonc()
    },
    get formatOnSaveMcfunction() {
      return editor.idePrefs.formatOnSaveMcfunction()
    },
    get formatOnSaveScript() {
      return editor.idePrefs.formatOnSaveScript()
    },
    get lspClient() {
      return editor.language.client()
    },
    get lspConnection() {
      return editor.language.connection()
    },
    parseJsonc,
    get toFileUri() {
      return editor.toFileUri
    },
    resolveFileIcon: command.resolveProjectFileIcon,
    get editorContexts() {
      return editor.contexts
    },
    get projectResourceServices() {
      return editor.resourceServices
    },
    subscribeProjectChange: session.library?.workspace?.subscribeProjectChange,
    saveText: editor.saveText,
    saveBytes: editor.saveBytes,
    readExternalText: editor.readExternalText,
    readExternalBytes: editor.readExternalBytes,
    ...runtime,
    listProjectFiles: editor.listFiles,
    webProjectRoot: editor.webRoot,
    publishOverlay: (path: string, source: DraftSource, dirty: boolean) =>
      editor.onOverlay({ path, source, dirty }),
    publishBinaryOverlay: (path: string, bytes: Uint8Array, dirty: boolean) =>
      editor.onImageOverlay({ path, bytes, dirty })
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
      tabsNow: api.tabsNow,
      groupNow: () => api.groupNow(id),
      isFocusedGroup: () => api.focusedGroupIdNow() === id,
      preservesFocus: () => editor.preservesFocus?.() ?? false,
      isCurrentTab: (tab: IdeTab) => api.isCurrentTab(id, tab),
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
      readonly: input.readonly,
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
      parseJsonc: api.parseSourceJsonc,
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
    } satisfies SalpEditorGroupInput
    const actions: EditorGroupActions = {
      focus: () => {
        const focus = () => api.onGroupFocus(id)
        if (editor.selectTab) editor.selectTab(focus, 'focus')
        else focus()
      },
      activateTab: tabId => {
        const select = () => api.activateTab(id, tabId)
        if (editor.selectTab) editor.selectTab(select)
        else select()
      },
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
    const controller = useSalpEditorGroup(props, actions)
    const group = createEditorGroup(props, controller, {
      focus: actions.focus,
      split: actions.splitRight,
      selectTab: select => (editor.selectTab ? editor.selectTab(select) : select())
    })
    /** The pane lives as long as the group has elements to show it in. */
    const pane = createMemo(() => {
      if (!group.binding.elements()) return null
      return untrack(() =>
        createGroupPanes({
          get tab() {
            return controller.activeTab()
          },
          session: controller.tabSession,
          get focused() {
            return props.focused
          },
          get services() {
            return controller.paneServices()
          },
          get actions() {
            return controller.paneActions()
          },
          tabHost: api.tabHost,
          tabIds: () => props.group.tabIds,
          tabsNow: api.tabsNow,
          isCurrentTab: props.isCurrentTab,
          isOpenTab: tab => api.isOpenTab(id, tab),
          keptStudios,
          binding: group.binding
        })
      )
    })
    createEffect(() => pane()?.shown() ?? null, controller.bindPane)
    onCleanup(api.bindGroup(id, controller, () => untrack(pane)?.hiddenNow()))
    return group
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

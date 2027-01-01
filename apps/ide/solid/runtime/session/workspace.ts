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
  type SalpEditorWorkspaceInput,
  type SalpEditorWorkspaceEmits
} from '~/workbench/editor/useSalpEditorWorkspace'
import {
  useSalpEditorGroup,
  type SalpEditorGroupInput,
  type SalpEditorGroupEmits
} from '~/workbench/editor/useSalpEditorGroup'
import { createGroupPanes } from '../editor/groupPanes'
import { createEditorGroup, type EditorWorkspace } from '../editor/group'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { TabHost } from '~/workbench/editor/tabHost'
import type { EditorWorkspaceDependencies } from '../serviceContracts'

type EventHandler<Events extends Record<string, unknown[]>> = <K extends keyof Events>(
  event: K,
  ...args: Events[K]
) => void

/** Getter inputs retain one canonical controller while preferences and services change. */
export function createWorkbenchWorkspace(page: EditorWorkspaceDependencies): EditorWorkspace {
  const { editor, command, status, runtime } = page
  const input = {
    readonly: false,
    get documents() {
      return editor.documents
    },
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
      return editor.language.client[0]()
    },
    get lspConnection() {
      return editor.language.connection[0]()
    },
    parseJsonc,
    get toFileUri() {
      return editor.toFileUri
    },
    get resolveFileIcon() {
      return command.resolveProjectFileIcon
    },
    get editorContexts() {
      return editor.contexts
    },
    get projectResourceServices() {
      return editor.resourceServices
    },
    subscribeProjectChange: page.library?.workspace?.subscribeProjectChange,
    get saveText() {
      return editor.saveText
    },
    get saveBytes() {
      return editor.saveBytes
    },
    get readExternalText() {
      return editor.readExternalText
    },
    get readExternalBytes() {
      return editor.readExternalBytes
    },
    get parseMcstructure() {
      return runtime.parseMcstructure
    },
    get assembleJigsawPreview() {
      return runtime.assembleJigsawPreview
    },
    get openMcstructureSession() {
      return runtime.openMcstructureSession
    },
    get listProjectFiles() {
      return editor.listFiles
    },
    get webProjectRoot() {
      return editor.webRoot
    },
    publishOverlay: (path: string, source: DraftSource, dirty: boolean) =>
      editor.onOverlay({ path, source, dirty }),
    publishBinaryOverlay: (path: string, bytes: Uint8Array, dirty: boolean) =>
      editor.onImageOverlay({ path, bytes, dirty })
  } satisfies SalpEditorWorkspaceInput
  const events: {
    [K in keyof SalpEditorWorkspaceEmits]: (...args: SalpEditorWorkspaceEmits[K]) => void
  } = {
    'request-close': editor.requestClose,
    'request-close-many': editor.requestCloseMany,
    'update:cursor': cursor => {
      status.cursor = cursor
    },
    'open-path': editor.openPath,
    'open-source': (path, position) => {
      void editor.openSource(path, { preview: false, position })
    },
    'open-with': editor.openWith,
    'reveal-path': editor.revealPath,
    'footer-hints-change': status.setHints
  }
  const emit: EventHandler<SalpEditorWorkspaceEmits> = (event, ...args) => {
    ;(events[event] as (...values: typeof args) => void)(...args)
  }
  const api = useSalpEditorWorkspace(input, emit)
  runWithOwner(null, () => page.editorRef[1](() => api.__exposed))
  onCleanup(() => {
    runWithOwner(null, () =>
      page.editorRef[1](previous => (previous === api.__exposed ? null : previous))
    )
  })
  const createGroup = (id: string) => {
    // Keep the departing group available to in-flight focus and navigation callbacks.
    let currentGroup = api.groups().find(group => group?.id === id)!
    const props = {
      currentTabs: api.currentTabs,
      currentGroup: () => api.currentGroup(id),
      isFocusedGroup: () => api.currentFocusedGroupId() === id,
      preservesFocus: () => editor.preservesFocus?.() ?? false,
      isCurrentTab: (tab: IdeTab, host: TabHost) => api.isCurrentTab(id, tab, host),
      get group() {
        currentGroup = api.groups().find(group => group?.id === id) ?? currentGroup
        return currentGroup
      },
      get tabs() {
        return api.tabs()
      },
      get documentIds() {
        return api.documentIds()
      },
      get focused() {
        return api.focusedGroupId() === id
      },
      get readonly() {
        return input.readonly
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
      parseJsonc: api.parseSourceJsonc,
      get toFileUri() {
        return input.toFileUri
      },
      get resolveFileIcon() {
        return input.resolveFileIcon
      },
      get tabHost() {
        return api.tabHost[0]()
      },
      isSaving: api.isSaving,
      get canSplit() {
        return api.canSplitGroup(id)
      },
      canSplitTab: (tabId: string) => api.canSplitTab(tabId, id),
      get otherGroups() {
        return api.otherGroupsFor(id)
      }
    } satisfies SalpEditorGroupInput
    const groupEvents: {
      [K in keyof SalpEditorGroupEmits]: (...args: SalpEditorGroupEmits[K]) => void
    } = {
      focus: () => {
        const focus = () => api.onGroupFocus(id)
        if (editor.selectTab) editor.selectTab(focus, 'focus')
        else focus()
      },
      select: tabId => {
        const select = () => api.onSelectTab(id, tabId)
        if (editor.selectTab) editor.selectTab(select)
        else select()
      },
      pin: api.onPinTab,
      unpin: api.onUnpinTab,
      'request-close': api.onRequestClose,
      'request-close-many': api.onRequestCloseMany,
      'update:cursor': cursor => api.onCursor(cursor, id),
      'split-right': () => api.onSplitRight(id),
      'move-tab': api.onMoveTab,
      'group-tab': api.onGroupTab,
      'split-tab': tabId => api.onSplitTab(tabId, id),
      'open-path': payload => api.onOpenPath(id, payload),
      'reveal-path': path => emit('reveal-path', path),
      'open-source': (path, position) => emit('open-source', path, position),
      'open-with': request => emit('open-with', request),
      'footer-hints-change': hints => api.onGroupFooterHintsChange(id, hints)
    }
    const groupEmit: EventHandler<SalpEditorGroupEmits> = (event, ...args) => {
      ;(groupEvents[event] as (...values: typeof args) => void)(...args)
    }
    const controller = useSalpEditorGroup(props, groupEmit)
    const group = createEditorGroup(props, controller, {
      focus: groupEvents.focus,
      split: groupEvents['split-right'],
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
          get focused() {
            return props.focused
          },
          get services() {
            return controller.paneServices()
          },
          get actions() {
            return controller.paneActions()
          },
          get tabHost() {
            return props.tabHost
          },
          tabIds: () => props.group.tabIds,
          currentTabs: api.currentTabs,
          isCurrentTab: props.isCurrentTab,
          isOpenTab: (tab, host) => api.isOpenTab(id, tab, host),
          binding: group.binding
        })
      )
    })
    createEffect(
      () => pane()?.() ?? null,
      handle => {
        controller.paneRef[1](() => handle)
        return () => controller.paneRef[1](previous => (previous === handle ? null : previous))
      }
    )
    return { group, controller }
  }
  const groups = mapArray(() => api.groups().flatMap(group => group?.id ?? []), createGroup)
  createEffect(groups, groups => {
    groups.forEach(({ controller }, index) => api.setGroupRef(index, controller.__exposed))
    return () => groups.forEach((_, index) => api.setGroupRef(index, null))
  })
  return {
    groups: createMemo(() => groups().map(({ group }) => group)),
    widths: api.splitSizeStyle,
    minSplitPercent: api.splits.minPercent,
    setLayout: api.splits.setLayout,
    resetWidths: api.splits.reset
  }
}

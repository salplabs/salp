import { createLifetime } from '~/runtime/owner'
import { createEffect, onCleanup, runWithOwner } from '@solidjs/signals'
import { parseJsonc } from '@salpland/ide-runtime/browser/shell'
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
import { createWorkbenchPane } from '../editor/pane'
import { useWorkbenchEditorGroupBridge } from '../editor/groupBridge'
import type { WorkbenchEditorWorkspaceBridge } from '../editor/bridge'
import type { EditorWorkspaceDependencies } from '../serviceContracts'

type EventHandler<Events extends Record<string, unknown[]>> = <K extends keyof Events>(
  event: K,
  ...args: Events[K]
) => void

/** Getter inputs retain one canonical controller while preferences and services change. */
export function createWorkbenchWorkspace(
  page: EditorWorkspaceDependencies,
  bridge: WorkbenchEditorWorkspaceBridge
) {
  const { editor, command, status, runtime } = page
  const input = {
    readonly: false,
    get documents() {
      return editor.documents
    },
    get colorMode() {
      return editor.colorMode
    },
    get theme() {
      return editor.theme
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
    get lspClient() {
      return editor.language.client[0]()
    },
    get lspConnection() {
      return editor.language.connection[0]()
    },
    get lspWorkspace() {
      return editor.language.workspace[0]()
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
    publishOverlay: (path: string, source: string, dirty: boolean) =>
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
    'open-source': path => {
      void editor.openSource(path, { preview: false })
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
  bridge.registerWorkspace({
    setSplitLayout: api.splits.setLayout,
    resetWidths: api.splits.reset
  })
  createEffect(
    () => ({
      ids: api
        .groups()
        .filter(Boolean)
        .map(group => group.id),
      focusedGroupId: api.focusedGroupId(),
      widths: [...api.splitSizeStyle()],
      minSplitPercent: api.splits.minPercent
    }),
    layout => bridge.publishLayout({ ...layout, ids: [...layout.ids], widths: [...layout.widths] })
  )

  const owner = createLifetime()
  let previousGroupCount = 0
  const groups = new Map<
    string,
    { scope: ReturnType<typeof createLifetime>; api: ReturnType<typeof useSalpEditorGroup> }
  >()
  createEffect(
    () =>
      api
        .groups()
        .filter(Boolean)
        .map(group => group.id),
    ids => {
      for (const [id, group] of groups)
        if (!ids.includes(id)) {
          group.scope.dispose()
          groups.delete(id)
        }
      owner.run(() => {
        for (const id of ids)
          if (!groups.has(id)) {
            const scope = createLifetime()
            try {
              const group = scope.run(() => {
                // Keep the departing group available to in-flight focus and navigation callbacks.
                let currentGroup = api.groups().find(group => group?.id === id)!
                const props = {
                  currentTabs: api.currentTabs,
                  currentGroup: () => api.currentGroup(id),
                  isFocusedGroup: () => api.currentFocusedGroupId() === id,
                  preservesFocus: () => editor.preservesFocus?.() ?? false,
                  isCurrentTab: (
                    tab: import('~/workbench/editor/ideTabs').IdeTab,
                    host: import('~/workbench/editor/tabHost').TabHost
                  ) => api.isCurrentTab(id, tab, host),
                  get group() {
                    currentGroup = api.groups().find(group => group?.id === id) ?? currentGroup
                    return currentGroup
                  },
                  get tabs() {
                    return api.tabs()
                  },
                  get documentsById() {
                    return api.documentsById()
                  },
                  get focused() {
                    return api.focusedGroupId() === id
                  },
                  get readonly() {
                    return input.readonly
                  },
                  get colorMode() {
                    return input.colorMode
                  },
                  get theme() {
                    return input.theme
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
                  get lspWorkspace() {
                    return input.lspWorkspace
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
                    if (editor.selectTab) editor.selectTab(focus)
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
                  'open-source': path => emit('open-source', path),
                  'open-with': request => emit('open-with', request),
                  'footer-hints-change': hints => api.onGroupFooterHintsChange(id, hints)
                }
                const groupEmit: EventHandler<SalpEditorGroupEmits> = (event, ...args) => {
                  ;(groupEvents[event] as (...values: typeof args) => void)(...args)
                }
                const controller = useSalpEditorGroup(props, groupEmit)
                const { binding } = useWorkbenchEditorGroupBridge(
                  props,
                  controller,
                  bridge,
                  () => groupEmit('focus'),
                  () => groupEmit('split-right'),
                  select => (editor.selectTab ? editor.selectTab(select) : select())
                )
                let paneScope: ReturnType<typeof createLifetime> | undefined
                createEffect(
                  () => !!binding.elements[0](),
                  mounted => {
                    paneScope?.dispose()
                    paneScope = undefined
                    if (!mounted) return
                    scope.run(() => {
                      paneScope = createLifetime()
                      paneScope.run(() => {
                        const handle = createWorkbenchPane({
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
                          currentTabs: api.currentTabs,
                          isCurrentTab: (tab, host) => api.isCurrentTab(id, tab, host),
                          binding
                        })
                        runWithOwner(null, () => controller.paneRef[1](() => handle))
                        onCleanup(() => {
                          runWithOwner(null, () =>
                            controller.paneRef[1](previous =>
                              previous === handle ? null : previous
                            )
                          )
                        })
                      })
                    })
                  }
                )
                onCleanup(() => paneScope?.dispose())
                return controller
              })!
              groups.set(id, { scope, api: group })
            } catch (cause) {
              scope.dispose()
              throw cause
            }
          }
      })
      ids.forEach((id, index) => api.setGroupRef(index, groups.get(id)?.api.__exposed ?? null))
      for (let index = ids.length; index < previousGroupCount; index++) api.setGroupRef(index, null)
      previousGroupCount = ids.length
    }
  )
  onCleanup(() => {
    for (const group of groups.values()) group.scope.dispose()
    groups.clear()
    for (let index = 0; index < previousGroupCount; index++) api.setGroupRef(index, null)
    owner.dispose()
  })
  return api
}

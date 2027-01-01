import { savesBytes, savesText } from './savedFiles'
import type { IdeActionGroup } from '~/utils/actions'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import { createSignal } from 'solid-js'
import { vi } from 'vitest'

export function workspaceDefaults() {
  return {
    readonly: false,
    lspClient: null,
    lspConnection: null,
    toFileUri: null,
    fontSize: 13,
    tabSize: 4,
    formatOnSaveJson: false,
    formatOnSaveJsonc: false,
    formatOnSaveMcfunction: false,
    formatOnSaveScript: false,
    resolveFileIcon: null,
    editorContexts: {},
    saveText: vi.fn(savesText(() => {})),
    saveBytes: vi.fn(savesBytes(() => {}))
  }
}

export function workspaceActions() {
  return {
    requestClose: vi.fn(),
    updateCursor: vi.fn(),
    openPath: vi.fn(),
    setHints: vi.fn()
  }
}

export function groupActions() {
  return {
    ...workspaceActions(),
    requestCloseMany: vi.fn(),
    focus: vi.fn(),
    activateTab: vi.fn(),
    pin: vi.fn(),
    unpin: vi.fn(),
    splitRight: vi.fn(),
    moveTab: vi.fn(),
    groupTab: vi.fn(),
    splitTab: vi.fn(),
    openSource: vi.fn(),
    openWith: vi.fn(),
    revealPath: vi.fn()
  }
}

export function mountedGroup(handle: EditorPaneHandle) {
  const [pane] = createSignal<EditorPaneHandle | null>(handle)
  return {
    pane,
    openTabMenu: () => false,
    canOpenTabMenu: () => false,
    runTabCommand: () => false,
    canRunTabCommand: () => false,
    localActionGroups: createSignal<IdeActionGroup[]>([])[0],
    runEditorAction: () => false,
    canRunEditorAction: () => false,
    getHistoryController: vi.fn(),
    getFooterHints: () => []
  }
}

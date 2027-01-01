import { savesBytes, savesText } from './savedFiles'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { MountedGroup } from '~/workbench/editor/groupInput'
import { createHistoryController } from '~/workbench/editor/history'
import { vi } from 'vitest'

export function workspaceDefaults() {
  return {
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
    revealPath: vi.fn(),
    selectTab: vi.fn((select: () => void) => select())
  }
}

/** A group that shows this editor and keeps others built, by their tab. */
export function mountedGroup(
  handle: EditorPaneHandle,
  hidden: ReadonlyMap<string, EditorPaneHandle> = new Map()
): MountedGroup {
  return {
    handle: () => handle,
    handleNow: () => handle,
    isReadonly: () => false,
    focusEditor: () => handle.focusEditor?.(),
    revealPosition: (line, column) => handle.revealPosition?.(line, column),
    openTabMenu: () => false,
    canOpenTabMenu: () => false,
    runTabCommand: () => false,
    canRunTabCommand: () => false,
    hiddenNow: () => hidden,
    toolbar: () => [],
    history: createHistoryController({
      canUndo: () => false,
      canRedo: () => false,
      undo() {},
      redo() {}
    }),
    footerHints: () => []
  }
}

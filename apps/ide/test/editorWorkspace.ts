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
    saveText: vi.fn(),
    saveBytes: vi.fn()
  }
}

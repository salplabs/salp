import { vi } from 'vitest'

export function workspaceDefaults() {
  return {
    readonly: false,
    lspClient: null,
    lspConnection: null,
    lspWorkspace: null,
    toFileUri: null,
    fontSize: 13,
    tabSize: 4,
    formatOnSaveJson: false,
    formatOnSaveJsonc: false,
    formatOnSaveMcfunction: false,
    resolveFileIcon: null,
    editorContexts: {},
    saveText: vi.fn(),
    saveBytes: vi.fn()
  }
}

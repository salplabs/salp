import type { IdeLspWorkspace } from '~/workbench/lsp/ideLspWorkspace'

export type HeadlessLspDocumentState = {
  workspace: IdeLspWorkspace | null
  uri: string | null
}

/**
 * Keep a visual editor's schema requests backed by the same canonical LSP
 * document as Text and Tree. Editors without a CodeMirror view of their own
 * (Flow, the Visual Editor) must explicitly own a headless document while
 * they are mounted.
 */
export function syncHeadlessLspDocument(
  previous: HeadlessLspDocumentState,
  workspace: IdeLspWorkspace | null | undefined,
  uri: string | null | undefined,
  filePath: string,
  source: string
): HeadlessLspDocumentState {
  if (
    previous.workspace &&
    previous.uri &&
    (previous.workspace !== workspace || previous.uri !== uri)
  ) {
    previous.workspace.closeExternalFile(previous.uri)
  }
  if (!workspace || !uri) return { workspace: null, uri: null }

  // The workspace knows the project's contributed languages.
  workspace.openExternalFile(uri, workspace.languageIdForPath(filePath), source)
  return { workspace, uri }
}

export function closeHeadlessLspDocument(
  state: HeadlessLspDocumentState
): HeadlessLspDocumentState {
  if (state.workspace && state.uri) state.workspace.closeExternalFile(state.uri)
  return { workspace: null, uri: null }
}

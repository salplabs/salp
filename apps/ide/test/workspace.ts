import { createEditorWorkspace } from '~/workbench/editor/useWorkspace'
import type { EditorDocumentInput } from '~/workbench/tabs/editorGroups'
import { createWorkspaceDocuments as createDocuments } from '~/files/useWorkspaceDocuments'
import { TabHost } from '~/workbench/editor/tabHost'
import { EditorCatalog } from '~/workbench/editor/editorCatalog'
import { editorCatalog } from './editors'

export function createWorkspaceDocuments(openedFiles?: Parameters<typeof createDocuments>[1]) {
  return createDocuments(new EditorCatalog(editorCatalog().definitions), openedFiles)
}

export function useWorkspace(initial?: EditorDocumentInput[], options?: { tabHost?: TabHost }) {
  const editors = options?.tabHost?.editors ?? new EditorCatalog(editorCatalog().definitions)
  const { documents } = createEditorWorkspace(options?.tabHost ?? new TabHost(editors))
  if (initial) for (const input of initial) documents.open(input)
  return documents
}

import { untrack } from '@solidjs/signals'
import type { CodeEditorInput } from '../../../app/workbench/codeEditor/types'
import type { SessionPane } from '~/workbench/editor/paneInput'

/** How the text editors within a form look, and which language server they ask. */
export function codeOptionsOf({ context }: SessionPane): Partial<CodeEditorInput> {
  const { fontSize, tabSize, indentSpaces, lspClient, lspUri } = untrack(context)
  return { fontSize, tabSize, indentSpaces, lspClient, lspUri, lspFeatureMode: 'interactive' }
}

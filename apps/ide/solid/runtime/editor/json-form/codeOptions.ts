import { untrack } from '@solidjs/signals'
import type { CodeEditorInput } from '../../../../app/workbench/codeEditor/types'
import type { NativePaneAdapterInput } from '../nativePaneInput'

/** How the text editors within a form look, and which language server they ask. */
export function codeOptionsOf(input: NativePaneAdapterInput): Partial<CodeEditorInput> {
  return untrack(() => {
    const { fontSize, tabSize, indentSpaces, lspClient, lspUri } = input.context() ?? {}
    return { fontSize, tabSize, indentSpaces, lspClient, lspUri, lspFeatureMode: 'interactive' }
  })
}

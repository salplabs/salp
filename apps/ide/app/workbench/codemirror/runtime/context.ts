import type { EditorView } from '@codemirror/view'
import type {
  CodeMirrorDocumentPort,
  CodeMirrorRuntimeOptions,
  ResolvedCodeMirrorInput
} from './types'

export type CodeMirrorContext = {
  input: ResolvedCodeMirrorInput
  document: CodeMirrorDocumentPort | undefined
  view: EditorView | null
  options: CodeMirrorRuntimeOptions
  standalone(): boolean
}

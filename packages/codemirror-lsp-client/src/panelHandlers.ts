import { Facet } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { DefinitionTarget } from './definition'
import type { WorkspaceMapping } from './client'
import type { WorkspaceFile } from './workspace'
import type { Range } from 'vscode-languageserver-protocol'

export type LSPMessage = { severity: 'error' | 'warning' | 'info'; message: string }
export type ReferenceLocation = { file: WorkspaceFile; range: Range }

/** Optional host presentation hooks. Standalone clients retain the default panels. */
export type LSPPanelHandlers = {
  message?: (view: EditorView, message: LSPMessage) => void
  definition?: (
    view: EditorView,
    targets: readonly DefinitionTarget[]
  ) => Promise<DefinitionTarget | null>
  /** The host owns the mapping until the reference UI closes. */
  references?: (
    view: EditorView,
    locations: readonly ReferenceLocation[],
    mapping: WorkspaceMapping
  ) => void
  closeReferences?: (view: EditorView) => boolean
}

export const lspPanelHandlers = Facet.define<LSPPanelHandlers, LSPPanelHandlers>({
  combine: values => Object.assign({}, ...values)
})

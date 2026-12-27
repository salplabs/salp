import type { EditorPanelCachePort } from '../../../app/workbench/panels/editorPanelLayoutCache'
import type { JsonFormCommand } from '../../../app/features/json-form/jsonFormContracts'
import type { LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import type { JsonFormViewState } from '../../../app/features/json-form/jsonFormViewState'
import type { CodeMirrorRuntimeInput } from '../../../app/workbench/codemirror/runtime/types'
import type { DocumentTransformOptions } from '../../../app/workbench/resources/editorResourceTypes'
import type { EditorLanguage } from '../../../app/workbench/codemirror/editorLanguage'
import type { IdeLspWorkspace } from '../../../app/workbench/lsp/ideLspWorkspace'
/** Only canonical document/session services cross the canonical editor boundary. */
export type JsonDocumentSnapshot = {
  source: string
  value: unknown
  syntaxError: string | null
  readOnly: boolean
  connection?: LanguageServerConnection | null
  workspace?: IdeLspWorkspace | null
  uri?: string | null
}
export type JsonModelPorts = {
  commandForKey?(event: KeyboardEvent): JsonFormCommand | undefined
  panelCache?: EditorPanelCachePort
  documentKey: string
  filePath: string
  viewState?: Record<string, unknown>
  initial: JsonDocumentSnapshot
  current(): boolean
  transform(
    update: (source: string, value: unknown) => string | null,
    options: DocumentTransformOptions
  ): Promise<boolean>
  persist(state: JsonFormViewState): void
  openSource(): void
  codeOptions(language: EditorLanguage): CodeMirrorRuntimeInput
}

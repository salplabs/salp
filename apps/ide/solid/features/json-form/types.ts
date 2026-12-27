import type { JSX } from '@solidjs/web'
import type { FormEdit, FormIssue, FormRow, FormSchema } from '@salpland/editor-json-form'
import type { JsonEditorCompletionPage } from '@salpland/ide-runtime/protocol'
import type { JsonFormCommand } from '../../../app/features/json-form/jsonFormContracts'
import type { CodeMirrorRuntimeInput } from '../../../app/workbench/codemirror/runtime/types'
import type { EditorLanguage } from '../../../app/workbench/codemirror/editorLanguage'

export type JsonFormExpansion = {
  expanded: string[]
  collapsed: string[]
}
export type JsonFormHandle = {
  reveal(pointer: string): void
  runRowCommand(command: JsonFormCommand): void
  canRunRowCommand(command: JsonFormCommand): boolean
}
export type JsonFormOptionLoader = (
  pointer: string,
  existing: readonly unknown[]
) => Promise<JsonEditorCompletionPage>
export type SolidJsonFormProps = {
  commandForKey?(event: KeyboardEvent): JsonFormCommand | undefined
  version?: unknown
  schema?: FormSchema
  value?: unknown
  rootPointer?: string
  rootLabel?: string
  readOnly?: boolean
  readonly?: boolean
  diagnostics?: ReadonlyMap<string, readonly FormIssue[]>
  filter?: string
  defaultExpandDepth?: number
  expansion?: JsonFormExpansion
  optionalProperties?: 'inline' | 'menu' | 'auto'
  showKeys?: boolean
  drillIn?: boolean
  resolveSchema?: (pointer: string, schema: FormSchema) => FormSchema
  isLoading?: (pointer: string) => boolean
  loadOptions?: JsonFormOptionLoader
  virtual?: boolean
  /** Content that scrolls with the rows, above them, inside one scroll container. */
  leading?: JSX.Element
  floatingAdd?: boolean
  documentKey?: string
  filePath?: string
  selectedPointer?: string | null
  class?: JSX.ClassValue
  codeOptions?: (pointer: string, language: EditorLanguage) => CodeMirrorRuntimeInput
  onEdit?(edit: FormEdit): void
  onExpansionChange?(value: JsonFormExpansion): void
  onSelectedPointerChange?(pointer: string | null): void
  onRows?(rows: FormRow[]): void
  onGesture?(phase: 'start' | 'end'): void
  onNavigate?(pointer: string | null): void
  ref?(handle: JsonFormHandle | null): void
}

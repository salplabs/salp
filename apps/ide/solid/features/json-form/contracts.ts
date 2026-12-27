import type { JsonFormCommand } from '../../../app/features/json-form/jsonFormContracts'
import type {
  FormEdit,
  FormFix,
  FormIssue,
  FormRow,
  FormSchema,
  TransformerEdit
} from '@salpland/editor-json-form'
import type { JsonTransformers } from '@salpland/ide-runtime/protocol'
import type {
  EditorPanelCommands,
  EditorPanelLayoutSnapshot
} from '@salpland/ui/editor-panel-model'
import type { CodeMirrorRuntimeInput } from '../../../app/workbench/codemirror/runtime/types'
import type { EditorLanguage } from '../../../app/workbench/codemirror/editorLanguage'
import type { NativeFeatureModel } from '../../editor/nativePane'
import type { JsonFormExpansion, JsonFormHandle, JsonFormOptionLoader } from './types'

export type JsonVisualSnapshot = {
  documentKey: string
  filePath: string
  readOnly: boolean
  source: string
  value: unknown
  schemaAvailable: boolean
  loading: boolean
  syntaxError: string | null
  status: string | null
  focus: string
  searching: boolean
  scalar: boolean
  trail: {
    pointer: string
    label: string
  }[]
  focusDescription: string | null
  focusIssues: readonly FormIssue[]
  diagnostics: Record<string, readonly FormIssue[]>
  transformers: JsonTransformers | null
  transformerIssues: ReadonlyArray<
    FormIssue & {
      transformer: string
    }
  >
  problemCount: number
  showKeys: boolean
  showAllOptional: boolean
  query: string
  form: {
    schema: FormSchema
    value: unknown
    pointer: string
    filter: string
    expansion: JsonFormExpansion
    selectedPointer: string | null
    version: number
  }
  panels: EditorPanelLayoutSnapshot
}
type JsonVisualCommands = {
  commandForKey?(event: KeyboardEvent): JsonFormCommand | undefined
  panels: EditorPanelCommands
  edit(change: FormEdit): void
  fix(change: FormFix): void
  editTransformers(change: TransformerEdit): void
  navigate(pointer: string | null): void
  focus(pointer: string): void
  gesture(phase: 'start' | 'end'): void
  expansion(value: JsonFormExpansion): void
  select(pointer: string | null): void
  observeRows(rows: FormRow[]): void
  resolveSchema(pointer: string, schema: FormSchema): FormSchema
  schemaAt(pointer: string): FormSchema
  isLoading(pointer: string): boolean
  loadOptions: JsonFormOptionLoader
  codeOptions(pointer: string, language: EditorLanguage): CodeMirrorRuntimeInput
  attach(handle: JsonFormHandle | null, header?: HTMLElement, element?: HTMLElement): () => void
  openSource(): void
}
export type JsonVisualModel = NativeFeatureModel<JsonVisualSnapshot, JsonVisualCommands>

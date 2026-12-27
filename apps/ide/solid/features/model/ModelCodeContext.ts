import { createContext } from 'solid-js'
import type { CodeMirrorRuntimeInput } from '../../../app/workbench/codemirror/runtime/types'

export const ModelCodeContext = createContext<{
  filePath(): string
  options(): Partial<CodeMirrorRuntimeInput>
}>()

import { createContext } from 'solid-js'
import type { CodeEditorInput } from '../../../workbench/codeEditor/types'

export const ModelCodeContext = createContext<{
  filePath(): string
  options(): Partial<CodeEditorInput>
}>()

import { createContext } from 'solid-js'
import type { CodeEditorInput } from '../../../app/workbench/codeEditor/types'

export const ModelCodeContext = createContext<{
  filePath(): string
  options(): Partial<CodeEditorInput>
}>()

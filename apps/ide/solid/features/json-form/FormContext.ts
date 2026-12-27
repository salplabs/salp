import { createContext, useContext } from 'solid-js'
import type { FormEdit } from '@salpland/editor-json-form'
import type { SolidJsonFormProps } from './types'

export type FormContextValue = {
  props: SolidJsonFormProps
  readOnly(): boolean
  selected(): string | null
  select(pointer: string | null): void
  valueAt(pointer: string): unknown
  edit(change: FormEdit): void
  open(pointer: string): void
  drag: {
    pointer: string
    parent: string
  } | null
  drop: {
    pointer: string
    placement: 'before' | 'after'
  } | null
}
export const FormContext = createContext<FormContextValue>()
export function useFormContext() {
  const value = useContext(FormContext)
  if (!value) throw new Error('JSON form parts need SolidJsonForm')
  return value
}

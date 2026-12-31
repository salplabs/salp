import { createEffect, onCleanup, untrack } from 'solid-js'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import { JsonForm } from '../../../app/features/json-form/jsonForm'
import { LocalText } from '../../../app/features/json-form/localText'
import type { CodeEditorInput } from '../../../app/workbench/codeEditor/types'
import { JsonFormSurface } from './JsonFormSurface'

const print = (value: unknown) => JSON.stringify(value ?? null, null, 2)

/** The form for a value that somebody else keeps. */
export function JsonValueForm(props: {
  value: unknown
  label: string
  identity: string
  readOnly?: boolean
  filePath?: string
  codeOptions?: () => Partial<CodeEditorInput>
  onChange(value: unknown): void
  onGestureStart?(): void
  onGestureEnd?(): void
}) {
  let last = untrack(() => props.value)
  const text = new LocalText(print(last))
  const json = new JsonForm(
    text.document,
    untrack(() => ({
      identity: props.identity,
      filePath: props.filePath,
      rootLabel: props.label,
      codeOptions: () => untrack(() => props.codeOptions?.() ?? {})
    }))
  )
  json.gesture = phase =>
    untrack(() => (phase === 'start' ? props.onGestureStart?.() : props.onGestureEnd?.()))
  text.watch(json.form, () => {
    if (json.form.isBroken) return
    last = json.form.tape.value(0)
    untrack(() => props.onChange(last))
  })
  createEffect(
    () => props.value,
    value => {
      if (jsonEquals(value, last)) return
      last = value
      text.sync(print(value))
    }
  )
  createEffect(
    () => !!props.readOnly,
    isReadonly => json.setReadonly(isReadonly)
  )
  onCleanup(() => {
    json.dispose()
    text.dispose()
  })
  return <JsonFormSurface json={json} label={props.label} isFitted class="max-h-96" />
}

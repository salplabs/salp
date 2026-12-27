import { createSignal } from 'solid-js'
import { ColorPicker } from '@salpland/ui'
import type { FormRow } from '@salpland/editor-json-form'
import { useObservedValue as useFormValue } from '../../utils/useObservedValue'

/** A color field's text draft commits at the same boundary as other scalar fields. */
export function FormColor(props: {
  row: FormRow
  readOnly: boolean
  onCommit(value: string): void
}) {
  const [draft, setDraft] = createSignal('', { ownedWrite: true })
  useFormValue(() => (typeof props.row.value === 'string' ? props.row.value : '#000000'), setDraft)
  return (
    <ColorPicker
      label={props.row.label}
      value={draft()}
      disabled={props.readOnly}
      onValueChange={setDraft}
      onValueCommit={value => {
        if (!props.readOnly && value !== props.row.value) props.onCommit(value)
      }}
    />
  )
}

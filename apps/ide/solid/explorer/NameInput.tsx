import { SidebarInlineInput } from '@salplabs/ui'
import type { Explorer } from '../runtime/explorer'

/** The name of a new entry, or the new name of one. */
export function NameInput(props: {
  input: Explorer['input']
  label: string
  pending: boolean
  selectStem?: boolean
}) {
  return (
    <SidebarInlineInput
      value={props.input.value()}
      label={props.label}
      selectStem={props.selectStem}
      pending={props.pending}
      message={props.input.message()}
      onValueChange={value => props.input.setValue(value)}
      onCommit={() => props.input.commit()}
      onCancel={() => props.input.cancel()}
    />
  )
}

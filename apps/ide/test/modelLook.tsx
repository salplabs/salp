import { fireEvent } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush } from 'solid-js'

// The Molang field is a code editor with its own tests; here it is a plain input.
export const ModelExpressionField = (props: {
  label: string
  value: string
  disabled?: boolean
  onCommit(value: string): void
}) => (
  <input
    aria-label={props.label}
    value={props.value}
    readOnly={props.disabled}
    onBlur={event => props.onCommit(event.currentTarget.value)}
  />
)

export const pick = async (combobox: string, option: string) => {
  fireEvent.keyDown(screen.getByRole('combobox', { name: combobox }), { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('option', { name: option }))
  flush()
}

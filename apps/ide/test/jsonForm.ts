import { fireEvent } from '@solidjs/testing-library'
import { flush } from 'solid-js'

/** The rows of a form on the page, by what they are called. */
export function formRow(container: ParentNode, name: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>('.form-rows .form-row')].find(
    element => element.style.display !== 'none' && element.firstElementChild!.textContent === name
  )
  if (!row) throw new Error(`No setting is called ${name}.`)
  return row
}

/** Clicks on a value, types another one and confirms it. */
export function commitFormValue(container: ParentNode, name: string, text: string, part = 0): void {
  const value = formRow(container, name).children[1]!
  fireEvent.click(value.children[part] ?? value)
  const field = container.querySelector<HTMLTextAreaElement>('textarea.form-field:not([hidden])')
  if (!field) return
  fireEvent.input(field, { target: { value: text } })
  fireEvent.keyDown(field, { key: 'Enter' })
  flush()
}

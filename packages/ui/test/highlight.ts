import { fireEvent } from '@solidjs/testing-library'
import { flush } from 'solid-js'

/** Arrows a combobox's highlight to the named option, as a keyboard user would. */
export function highlightOption(input: HTMLElement, name: string) {
  for (let step = 0; step < 50; step++) {
    const id = input.getAttribute('aria-activedescendant')
    if (id && document.getElementById(id)?.textContent?.trim() === name) return
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyUp(input, { key: 'ArrowDown' })
    flush()
  }
  throw new Error(`No option named ${name} could be highlighted`)
}

import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal, For } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { Listbox, ListboxOption } from './listbox'

it('is one tab stop whose arrow keys select, while an option can keep a key for itself', async () => {
  const moved = vi.fn()
  const [value, setValue] = createSignal<string | null>('1')
  render(() => (
    <Listbox ariaLabel="Frames" orientation="horizontal" value={value()} onValueChange={setValue}>
      <For each={['0', '1', '2']}>
        {slot => (
          <ListboxOption
            value={slot}
            aria-label={`Frame ${Number(slot) + 1}`}
            onKeyDown={(event: KeyboardEvent) => {
              if (!event.altKey) return
              event.preventDefault()
              moved(slot, event.key)
            }}
          />
        )}
      </For>
    </Listbox>
  ))
  await settled()
  const second = screen.getByRole('option', { name: 'Frame 2' })
  expect(second.getAttribute('aria-selected')).toBe('true')
  expect(second.tabIndex).toBe(0)
  expect(screen.getByRole('option', { name: 'Frame 1' }).tabIndex).toBe(-1)
  second.focus()
  fireEvent.keyDown(second, { key: 'ArrowRight' })
  await settled()
  expect(value()).toBe('2')
  const third = screen.getByRole('option', { name: 'Frame 3' })
  expect(document.activeElement).toBe(third)
  fireEvent.keyDown(third, { key: 'ArrowLeft', altKey: true })
  await settled()
  expect(moved).toHaveBeenCalledExactlyOnceWith('2', 'ArrowLeft')
  expect(value()).toBe('2')
  fireEvent.click(screen.getByRole('option', { name: 'Frame 1' }))
  await settled()
  expect(value()).toBe('0')
})

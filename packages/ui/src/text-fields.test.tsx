import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { Input, NumberField } from './controls'

it('shows what the owner made of the typed text', async () => {
  const [value, setValue] = createSignal('a')
  render(() => (
    <Input
      ariaLabel="Name"
      value={value()}
      onValueChange={next => setValue(next.replace(/\W/g, ''))}
    />
  ))
  const input = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
  fireEvent.input(input, { target: { value: 'ab' } })
  await Promise.resolve()
  expect([value(), input.value]).toEqual(['ab', 'ab'])
  // The value stays the same here, so no effect of it would run.
  fireEvent.input(input, { target: { value: 'ab!' } })
  await Promise.resolve()
  expect([value(), input.value]).toEqual(['ab', 'ab'])
})

it('follows attributes that the caller changes', () => {
  const [open, setOpen] = createSignal(false)
  render(() => (
    <Input
      ariaLabel="Find"
      value=""
      onValueChange={() => {}}
      inputProps={{ 'aria-expanded': open() ? 'true' : 'false', class: 'mine' }}
    />
  ))
  const input = screen.getByRole('textbox', { name: 'Find' })
  expect(input.getAttribute('aria-expanded')).toBe('false')
  expect(input.classList.contains('mine')).toBe(true)
  setOpen(true)
  flush()
  expect(input.getAttribute('aria-expanded')).toBe('true')
})

it('reports numbers within the bounds while typing and brings the rest into them', () => {
  const [value, setValue] = createSignal<number | null>(5)
  const changed = vi.fn(setValue)
  render(() => (
    <NumberField label="Size" value={value()} min={2} max={20} step={2} onValueChange={changed} />
  ))
  const input = screen.getByRole('textbox', { name: 'Size' }) as HTMLInputElement
  const type = (text: string) => {
    fireEvent.input(input, { target: { value: text } })
    flush()
  }
  type('1')
  expect(changed).not.toHaveBeenCalled()
  type('12')
  expect(changed).toHaveBeenLastCalledWith(12)
  type('120')
  expect(value()).toBe(12)
  fireEvent.blur(input)
  flush()
  expect([value(), input.value]).toEqual([20, '20'])
  type('-')
  fireEvent.keyDown(input, { key: 'Enter' })
  flush()
  expect([value(), input.value]).toEqual([20, '20'])
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  flush()
  expect(value()).toBe(18)
  fireEvent.keyDown(input, { key: 'ArrowDown', shiftKey: true })
  flush()
  expect(value()).toBe(2)
  expect(
    (screen.getByRole('button', { name: 'Decrease value' }) as HTMLButtonElement).disabled
  ).toBe(true)
})

it('keeps stepping while a stepper is held', () => {
  vi.useFakeTimers()
  try {
    const [value, setValue] = createSignal<number | null>(0)
    render(() => <NumberField label="Size" value={value()} max={5} onValueChange={setValue} />)
    const button = screen.getByRole('button', { name: 'Increase value' })
    fireEvent.pointerDown(button, { button: 0 })
    flush()
    expect(value()).toBe(1)
    for (let step = 0; step < 30; step++) {
      vi.advanceTimersByTime(60)
      flush()
    }
    expect(value()).toBe(5)
  } finally {
    vi.useRealTimers()
  }
})

it('brings a typed zero into the bounds and keeps every digit of a long number', () => {
  const changed = vi.fn()
  const view = render(() => (
    <NumberField label="Size" value={12} min={10} onValueChange={changed} />
  ))
  const field = view.getByLabelText('Size')
  fireEvent.input(field, { target: { value: '0' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(changed).toHaveBeenLastCalledWith(10)
  fireEvent.input(field, { target: { value: '1234567890123456' } })
  expect(changed).toHaveBeenLastCalledWith(1234567890123456)
})

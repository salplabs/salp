import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { NumberScrubField } from './number-scrub-field'
import { evaluateNumberExpression, formatStudioNumber } from './number-expression'
import { VectorField } from '../studio/vector-field'
afterEach(cleanup)

it('evaluates only finite arithmetic', () => {
  expect(evaluateNumberExpression('16/2+1')).toBe(9)
  expect(evaluateNumberExpression(' -(4 * 0.5) ')).toBe(-2)
  expect(evaluateNumberExpression('2^3^2')).toBe(512)
  expect(evaluateNumberExpression('7 % 4 + .5')).toBe(3.5)
  expect(evaluateNumberExpression('1,5')).toBe(1.5)
  for (const text of ['', '1/0', 'alert(1)', '2 3', '1 +', '(1', '1,5,2'])
    expect(evaluateNumberExpression(text), text).toBeNull()
  expect(formatStudioNumber(-0.00001)).toBe('0')
  expect(formatStudioNumber(1 / 3)).toBe('0.3333')
})

it.each([
  ['en-US', '1,000', 1000],
  ['en-US', '1,000*2 + 0,5', 2000.5],
  ['en-US', '1,000,000.5', 1000000.5],
  ['en-US', '0.0000001e7+1', 2],
  ['de-DE', '1.000,5', 1000.5],
  ['de-DE', '1,125', 1.125],
  // The field itself writes fractions with a point.
  ['de-DE', '1.125', 1.125]
])('reads numbers like the plain number field: %s %s', (language, typed, value) => {
  const locale = vi.spyOn(navigator, 'language', 'get').mockReturnValue(language)
  expect(evaluateNumberExpression(typed)).toBe(value)
  locale.mockRestore()
})

it('commits typed arithmetic once on Enter, steps with arrows and reverts on Escape', () => {
  const change = vi.fn()
  function Fixture() {
    const [value, setValue] = createSignal(4)
    return (
      <NumberScrubField
        ariaLabel="Origin X"
        axis="X"
        value={value()}
        step={0.5}
        min={0}
        onValueChange={next => {
          change(next)
          setValue(next)
        }}
      />
    )
  }
  render(Fixture)
  const input = screen.getByRole('spinbutton', { name: 'Origin X' }) as HTMLInputElement
  fireEvent.focus(input)
  fireEvent.input(input, { target: { value: '16/2+1' } })
  expect(change).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter' })
  flush()
  expect(change).toHaveBeenLastCalledWith(9)
  fireEvent.focus(input)
  fireEvent.keyDown(input, { key: 'ArrowUp', shiftKey: true })
  flush()
  expect(change).toHaveBeenLastCalledWith(14)
  fireEvent.input(input, { target: { value: 'nope' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  flush()
  expect(input.getAttribute('aria-invalid')).toBe('true')
  fireEvent.keyDown(input, { key: 'Escape' })
  flush()
  expect(input.getAttribute('aria-invalid')).toBeNull()
  expect(input.value).toBe('14')
  fireEvent.focus(input)
  fireEvent.input(input, { target: { value: '-5' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  flush()
  expect(change).toHaveBeenLastCalledWith(0)
})

it.each([false, true])(
  'scrubs and cancels from the axis handle (commit on end %s)',
  async commitOnEnd => {
    const [value, setValue] = createSignal(2)
    const change = vi.fn(),
      start = vi.fn(),
      end = vi.fn()
    render(() => (
      <NumberScrubField
        ariaLabel="Size X"
        commitOnEnd={commitOnEnd}
        axis="X"
        value={value()}
        onValueChange={change}
        onScrubStart={start}
        onScrubEnd={end}
      />
    ))
    const handle = document.querySelector<HTMLElement>('[data-slot="scrub-handle"]')!
    const pointer = (target: EventTarget, type: string, values: Record<string, unknown>) => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.assign(event, { button: 0, pointerId: 3, clientX: 0, clientY: 0, ...values })
      target.dispatchEvent(event)
    }
    // ui-sdk reports a drag's moves at most once a frame.
    const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
    const input = screen.getByRole('spinbutton', { name: 'Size X' })
    fireEvent.focus(input)
    pointer(handle, 'pointerdown', { clientX: 10 })
    pointer(document, 'pointermove', { clientX: 11 })
    await frame()
    expect(start).not.toHaveBeenCalled()
    pointer(document, 'pointermove', { clientX: 14 })
    await frame()
    pointer(document, 'pointermove', { clientX: 26 })
    await frame()
    expect(start).toHaveBeenCalledOnce()
    if (commitOnEnd) expect(change).not.toHaveBeenCalled()
    else expect(change).toHaveBeenLastCalledWith(5)
    pointer(document, 'pointerup', {})
    expect(change).toHaveBeenLastCalledWith(5)
    expect(end).toHaveBeenLastCalledWith(5, false)
    fireEvent.focus(input)
    pointer(handle, 'pointerdown', { clientX: 10 })
    pointer(document, 'pointermove', { clientX: 30 })
    await frame()
    pointer(document, 'pointermove', { clientX: 38 })
    await frame()
    fireEvent.blur(input)
    fireEvent.keyDown(document, { key: 'Escape' })
    if (commitOnEnd) expect(change).toHaveBeenCalledOnce()
    else expect(change).toHaveBeenLastCalledWith(2)
    expect(end).toHaveBeenLastCalledWith(2, true)
    if (commitOnEnd) {
      // The inspector now shows a different geometry.
      setValue(128)
      flush()
      fireEvent.focus(input)
      fireEvent.blur(input)
      expect(change).toHaveBeenCalledOnce()
    }
  }
)

it('renders the dense row layout with axis-colored handles and per-axis names', () => {
  const change = vi.fn()
  render(() => <VectorField layout="row" label="Pivot" value={[1, 2, 3]} onValueChange={change} />)
  const group = screen.getByRole('group', { name: 'Pivot' })
  expect(group.querySelectorAll('[data-slot="scrub-handle"]')).toHaveLength(3)
  const y = screen.getByRole('spinbutton', { name: 'Pivot Y' })
  fireEvent.focus(y)
  fireEvent.input(y, { target: { value: '8' } })
  fireEvent.keyDown(y, { key: 'Enter' })
  expect(change).toHaveBeenCalledWith([1, 8, 3], 1)
})

it('announces arrow steps before committing on blur', () => {
  const change = vi.fn()
  render(() => <NumberScrubField ariaLabel="Width" value={64} commitOnEnd onValueChange={change} />)
  const input = screen.getByRole('spinbutton', { name: 'Width' })
  fireEvent.focus(input)
  fireEvent.keyDown(input, { key: 'ArrowUp' })
  flush()
  expect(input.getAttribute('aria-valuenow')).toBe('65')
  expect(change).not.toHaveBeenCalled()
  fireEvent.blur(input)
  expect(change).toHaveBeenCalledExactlyOnceWith(65)
})

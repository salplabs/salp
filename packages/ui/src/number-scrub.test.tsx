import { cleanup, fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { IconProvider, createIconRegistry } from './icon-registry'
import { NumberScrubHandle } from './controls/number-scrub-handle'
import { NumberScrubField } from './controls/number-scrub-field'
import { GraphField } from './graph/graph-field'
afterEach(cleanup)

function pointer(
  target: Element | Document,
  type: string,
  x: number,
  options: Partial<PointerEvent> = {}
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    button: 0,
    ...options
  })
  Object.defineProperty(event, 'pointerId', { value: options.pointerId ?? 1 })
  target.dispatchEvent(event)
  flush()
}
/** ui-sdk reports a drag's moves at most once a frame. */
async function move(target: Element | Document, x: number, options: Partial<PointerEvent> = {}) {
  pointer(target, 'pointermove', x, options)
  await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
  flush()
}

describe('numeric scrub gestures', () => {
  it('uses the provider glyph, waits out the dead zone, clamps, cancels and releases listeners', async () => {
    const changed = vi.fn(),
      start = vi.fn(),
      end = vi.fn()
    const registry = createIconRegistry([
      {
        prefix: 'lucide',
        icons: { 'move-horizontal': { body: '<path d="M1 2h3"/>', width: 24, height: 24 } }
      }
    ])
    const view = render(() => (
      <IconProvider registry={registry}>
        <NumberScrubHandle
          label="Adjust speed"
          value={2}
          step={0.1}
          min={0}
          max={5}
          onValueChange={changed}
          onScrubStart={start}
          onScrubEnd={end}
        />
      </IconProvider>
    ))
    const button = view.getByRole('button', { name: 'Adjust speed' })
    expect(button.querySelector('path')?.getAttribute('d')).toBe('M1 2h3')
    pointer(button, 'pointerdown', 10)
    await move(document, 11, { shiftKey: true })
    expect(start).not.toHaveBeenCalled()
    await move(document, 14, { shiftKey: true })
    expect(start).toHaveBeenCalledOnce()
    // Four pixels per increment, Shift ×10.
    await move(document, 18, { shiftKey: true })
    expect(changed).toHaveBeenLastCalledWith(3)
    await move(document, 40, { shiftKey: true })
    expect(changed).toHaveBeenLastCalledWith(5)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(changed).toHaveBeenLastCalledWith(2)
    expect(end).toHaveBeenLastCalledWith(2, true)
    const count = changed.mock.calls.length
    await move(document, 60)
    expect(changed).toHaveBeenCalledTimes(count)
    pointer(button, 'pointerdown', 0)
    view.unmount()
    await move(document, 30)
    expect(changed).toHaveBeenCalledTimes(count)
  })

  it('steps the handle from the keyboard and respects disabled', () => {
    const end = vi.fn()
    let disable!: (value: boolean) => void
    const [value, setValue] = createSignal(1)
    const view = render(() => {
      const [disabled, setDisabled] = createSignal(false)
      disable = setDisabled
      return (
        <NumberScrubHandle
          label="Adjust scale"
          value={value()}
          onValueChange={setValue}
          step={0.5}
          min={0}
          max={3}
          disabled={disabled()}
          onScrubEnd={end}
        />
      )
    })
    const handle = view.getByRole('button', { name: 'Adjust scale' })
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    flush()
    expect(value()).toBe(1.5)
    fireEvent.keyDown(handle, { key: 'End' })
    flush()
    expect(value()).toBe(3)
    disable(true)
    flush()
    fireEvent.keyDown(handle, { key: 'Home' })
    flush()
    expect(value()).toBe(3)
    expect(end).toHaveBeenCalledTimes(2)
  })
})

it('labels and describes the number field through Field and clears only when allowed', async () => {
  const [value, setValue] = createSignal<number | null>(4)
  const view = render(() => (
    <>
      <NumberScrubField
        label="Texture size"
        description="Pixels per side."
        size="md"
        value={value()}
        placeholder="None"
        onValueChange={setValue}
        onClear={() => setValue(null)}
      />
      <NumberScrubField ariaLabel="Copies" value={2} onValueChange={() => {}} />
    </>
  ))
  // ui-sdk's Field links its parts a microtask after they mount.
  await settled()
  const input = view.getByRole('spinbutton', { name: 'Texture size' }) as HTMLInputElement
  expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(
    'Pixels per side.'
  )
  fireEvent.focus(input)
  fireEvent.input(input, { target: { value: '' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  flush()
  expect(value()).toBeNull()
  expect(input.value).toBe('')
  expect(input.placeholder).toBe('None')
  const copies = view.getByRole('spinbutton', { name: 'Copies' }) as HTMLInputElement
  fireEvent.focus(copies)
  fireEvent.input(copies, { target: { value: '' } })
  fireEvent.keyDown(copies, { key: 'Enter' })
  flush()
  expect(copies.getAttribute('aria-invalid')).toBe('true')
})

it('previews a graph number scrub and commits it once, keeping non-numbers editable as text', async () => {
  const commit = vi.fn()
  const view = render(() => (
    <>
      <GraphField label="Delay" type="number" value={2} onCommit={commit} />
      <GraphField label="Speed" type="number" value="q.speed" onCommit={commit} />
    </>
  ))
  const input = view.getByRole('spinbutton', { name: 'Delay' }) as HTMLInputElement
  const handle = input.parentElement!.querySelector('[data-slot="scrub-handle"]')!
  pointer(handle, 'pointerdown', 0)
  await move(document, 4)
  await move(document, 12)
  expect(input.value).toBe('4')
  expect(commit).not.toHaveBeenCalled()
  pointer(document, 'pointerup', 12)
  expect(commit).toHaveBeenCalledExactlyOnceWith(4)
  expect((view.getByRole('textbox', { name: 'Speed' }) as HTMLInputElement).value).toBe('q.speed')
})

it.each([false, true])(
  'preserves an untouched high precision number on blur (readOnly %s)',
  readOnly => {
    const change = vi.fn()
    const view = render(() => (
      <NumberScrubField
        ariaLabel="Inflate"
        readOnly={readOnly}
        value={1.234567}
        onValueChange={change}
      />
    ))
    const input = view.getByRole('spinbutton', { name: 'Inflate' })
    input.focus()
    flush()
    input.blur()
    flush()
    expect(change).not.toHaveBeenCalled()
  }
)

it('keeps the scrubbed value when a focused number loses focus', async () => {
  const [value, setValue] = createSignal(2)
  const view = render(() => (
    <NumberScrubField ariaLabel="Width" value={value()} onValueChange={setValue} />
  ))
  const input = view.getByRole('spinbutton', { name: 'Width' }) as HTMLInputElement
  input.focus()
  flush()
  pointer(input.parentElement!.querySelector('[data-slot="scrub-handle"]')!, 'pointerdown', 0)
  await move(document, 4)
  await move(document, 16)
  pointer(document, 'pointerup', 16)
  expect(value()).toBe(5)
  input.blur()
  flush()
  expect(value()).toBe(5)
  expect(input.value).toBe('5')
})

it('clears a cancelled scrub that started empty without publishing zero', async () => {
  const [value, setValue] = createSignal<number | null>(null)
  const change = vi.fn((next: number) => setValue(next))
  const view = render(() => (
    <NumberScrubField
      ariaLabel="Radius"
      value={value()}
      onValueChange={change}
      onClear={() => setValue(null)}
    />
  ))
  const input = view.getByRole('spinbutton', { name: 'Radius' }) as HTMLInputElement
  pointer(input.parentElement!.querySelector('[data-slot="scrub-handle"]')!, 'pointerdown', 0)
  await move(document, 4)
  await move(document, 16)
  expect(value()).toBe(3)
  fireEvent.keyDown(document, { key: 'Escape' })
  flush()
  expect(value()).toBeNull()
  expect(change).not.toHaveBeenCalledWith(0)
  expect(input.value).toBe('')
})

it('consumes Escape and blurs an untouched number', () => {
  const view = render(() => (
    <NumberScrubField ariaLabel="Width" value={2} onValueChange={() => {}} />
  ))
  const input = view.getByRole('spinbutton')
  input.focus()
  expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false)
  expect(document.activeElement).not.toBe(input)
})

it.each([
  [true, true],
  [false, true],
  [true, false],
  [false, false]
])(
  'keeps arithmetic only while focused after scrubbing (cancel %s, focused %s)',
  async (cancel, focused) => {
    const [value, setValue] = createSignal(2)
    const view = render(() => (
      <NumberScrubField
        ariaLabel="Width"
        value={value()}
        max={cancel ? 50 : 2}
        onValueChange={setValue}
      />
    ))
    const input = view.getByRole('spinbutton', { name: 'Width' }) as HTMLInputElement
    input.focus()
    fireEvent.input(input, { target: { value: '6*7' } })
    flush()
    pointer(input.parentElement!.querySelector('[data-slot="scrub-handle"]')!, 'pointerdown', 0)
    await move(document, 4)
    await move(document, 16)
    if (!focused) input.blur()
    if (cancel) fireEvent.keyDown(document, { key: 'Escape' })
    else pointer(document, 'pointerup', 16)
    flush()
    expect(value()).toBe(2)
    if (focused) expect(input.value).toBe('6*7')
    else {
      setValue(128)
      flush()
      expect(input.value).toBe('128')
      input.focus()
      input.blur()
      flush()
      expect(value()).toBe(128)
    }
  }
)

it.each(['refocus', 'empty'])('discards arithmetic superseded during a scrub (%s)', async mode => {
  const [value, setValue] = createSignal<number | null>(mode === 'empty' ? null : 2)
  const view = render(() => (
    <NumberScrubField
      ariaLabel="Width"
      value={value()}
      max={mode === 'empty' ? 50 : 2}
      onValueChange={setValue}
    />
  ))
  const input = view.getByRole('spinbutton')
  input.focus()
  fireEvent.input(input, { target: { value: '6*7' } })
  flush()
  pointer(input.parentElement!.querySelector('[data-slot="scrub-handle"]')!, 'pointerdown', 0)
  await move(document, 4)
  await move(document, 16)
  if (mode === 'empty') {
    expect(value()).toBe(3)
    await move(document, 4)
  } else {
    input.blur()
    setValue(1)
    flush()
    input.focus()
  }
  pointer(document, 'pointerup', mode === 'empty' ? 4 : 16)
  flush()
  input.blur()
  flush()
  expect(value()).toBe(mode === 'empty' ? 0 : 1)
})

it('keeps arithmetic when an empty field is scrubbed against its minimum', async () => {
  const change = vi.fn()
  const view = render(() => (
    <NumberScrubField ariaLabel="Width" value={null} min={0} onValueChange={change} />
  ))
  const input = view.getByRole('spinbutton')
  input.focus()
  fireEvent.input(input, { target: { value: '6*7' } })
  flush()
  pointer(input.parentElement!.querySelector('[data-slot="scrub-handle"]')!, 'pointerdown', 0)
  await move(document, -4)
  await move(document, -16)
  pointer(document, 'pointerup', -16)
  flush()
  expect(change).not.toHaveBeenCalled()
  input.blur()
  expect(change).toHaveBeenCalledExactlyOnceWith(42)
})

it.each([false, true])(
  'does not restore an old selection after blur and refocus (deferred %s)',
  async deferred => {
    const [value, setValue] = createSignal(2)
    const view = render(() => (
      <NumberScrubField
        ariaLabel="Width"
        value={value()}
        commitOnEnd={deferred}
        onValueChange={setValue}
      />
    ))
    const input = view.getByRole('spinbutton')
    input.focus()
    fireEvent.input(input, { target: { value: '6*7' } })
    flush()
    pointer(input.parentElement!.querySelector('[data-slot="scrub-handle"]')!, 'pointerdown', 0)
    await move(document, 4)
    await move(document, 16)
    input.blur()
    setValue(128)
    flush()
    input.focus()
    fireEvent.keyDown(document, { key: 'Escape' })
    flush()
    input.blur()
    flush()
    expect(value()).toBe(128)
  }
)

it('commits whitespace-only changes once in graph text fields', () => {
  const [value, setValue] = createSignal('cat')
  const commit = vi.fn((next: string | number | boolean) => setValue(String(next)))
  const view = render(() => (
    <GraphField label="Name" type="string" value={value()} onCommit={commit} />
  ))
  const input = view.getByRole('textbox')
  input.focus()
  flush()
  fireEvent.input(input, { target: { value: 'cat ' } })
  flush()
  input.blur()
  flush()
  expect(value()).toBe('cat ')
  input.focus()
  flush()
  input.blur()
  flush()
  expect(commit).toHaveBeenCalledExactlyOnceWith('cat ')
})

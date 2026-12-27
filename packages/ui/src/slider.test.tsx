import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { Slider } from './controls/slider'

it('keeps one accessible native range while its theme track and orientation change', () => {
  const capture = OBSERVE!.diagnostics.capture()
  const [value, setValue] = createSignal(0)
  const [vertical, setVertical] = createSignal(false)
  const [custom, setCustom] = createSignal(false)
  const committed = vi.fn()
  const view = render(() => (
    <Slider
      label="Preview speed"
      value={value()}
      onValueChange={setValue}
      onValueCommit={committed}
      min={0}
      max={100}
      orientation={vertical() ? 'vertical' : 'horizontal'}
      track={custom() ? <span>Custom color track</span> : undefined}
    />
  ))
  try {
    const input = view.getByRole('slider', { name: 'Preview speed' }) as HTMLInputElement
    const frame = input.closest<HTMLElement>('[data-slot="slider"]')!
    const thumb = frame.querySelector('[data-slot="slider-thumb"]')
    expect(thumb?.contains(input)).toBe(true)
    expect(frame.querySelector('[data-slot="slider-track"]')).not.toBeNull()
    expect(frame.querySelector('[data-slot="slider-indicator"]')).not.toBeNull()
    fireEvent.input(input, { target: { value: '74' } })
    flush()
    // ui-sdk commits when the interaction ends, like a key coming up.
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowRight' })
    flush()
    fireEvent.keyUp(input, { key: 'ArrowRight' })
    expect(committed).toHaveBeenCalledExactlyOnceWith(75)
    setVertical(true)
    setCustom(true)
    flush()
    expect(view.getByRole('slider', { name: 'Preview speed' })).toBe(input)
    expect(frame.querySelector('[data-slot="slider-thumb"]')).toBe(thumb)
    expect(input.valueAsNumber).toBe(75)
    expect(input.getAttribute('aria-orientation')).toBe('vertical')
    expect(frame.querySelector('[data-slot="slider-indicator"]')).toBeNull()
    expect(frame.querySelector('[data-slot="slider-track"]')?.textContent).toBe(
      'Custom color track'
    )
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|NO_OWNER|PRIMITIVE_IN_EFFECT_CALLBACK/.test(event.code)
      )
    ).toEqual([])
  } finally {
    capture.stop()
  }
})

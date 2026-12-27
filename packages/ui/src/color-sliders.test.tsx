import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { HueSlider, OpacitySlider } from './color-sliders'

describe('color slider parts', () => {
  it('round trips native hue and percentage edits with clamped bounds and meaningful value text', () => {
    const committed = vi.fn()
    const [hue, setHue] = createSignal(0)
    const [opacity, setOpacity] = createSignal(50)
    const [color, setColor] = createSignal('#ff0000')
    const capture = OBSERVE!.diagnostics.capture()
    const view = render(() => (
      <>
        <HueSlider
          value={hue()}
          min={60}
          max={240}
          onValueChange={setHue}
          onValueCommit={committed}
        />
        <OpacitySlider
          label="Paint opacity"
          color={color()}
          value={opacity()}
          min={10}
          max={90}
          onValueChange={setOpacity}
        />
      </>
    ))
    flush()
    const hueInput = view.getByRole('slider', { name: 'Hue' }) as HTMLInputElement
    const alphaInput = view.getByRole('slider', { name: 'Paint opacity' }) as HTMLInputElement
    expect(hueInput.valueAsNumber).toBe(60)
    expect(hueInput.getAttribute('aria-valuetext')).toBe('60 degrees')
    fireEvent.input(hueInput, { target: { value: '120' } })
    flush()
    expect(hue()).toBe(120)
    // ui-sdk commits when the interaction ends, like a key coming up.
    hueInput.focus()
    fireEvent.keyDown(hueInput, { key: 'ArrowRight' })
    flush()
    fireEvent.keyUp(hueInput, { key: 'ArrowRight' })
    expect(hue()).toBe(121)
    expect(committed).toHaveBeenCalledExactlyOnceWith(121)
    fireEvent.input(alphaInput, { target: { value: '100' } })
    flush()
    expect(opacity()).toBe(90)
    expect(alphaInput.getAttribute('aria-valuetext')).toBe('90%')
    setColor('#0000ff')
    flush()
    expect(view.getByRole('slider', { name: 'Paint opacity' })).toBe(alphaInput)
    expect(
      alphaInput.closest('[data-slot="slider-track"]')?.querySelector('[aria-hidden="true"]')
        ?.textContent
    ).toBe('')
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|NO_OWNER|PRIMITIVE_IN_EFFECT_CALLBACK/.test(event.code)
      )
    ).toEqual([])
    capture.stop()
  })
  it('keeps disabled and readonly controls inert while preserving native keyboard focus semantics', () => {
    const changed = vi.fn()
    const [locked, setLocked] = createSignal(false)
    const view = render(() => (
      <>
        <HueSlider
          ariaLabel="Vertical hue"
          orientation="vertical"
          value={180}
          onValueChange={changed}
          disabled={locked()}
        />
        <OpacitySlider
          ariaLabel="Readonly alpha"
          color="#ff0000"
          value={40}
          readOnly
          onValueChange={changed}
        />
        <OpacitySlider
          ariaLabel="Fixed alpha"
          color="#000000"
          value={30}
          min={30}
          max={20}
          onValueChange={changed}
        />
      </>
    ))
    flush()
    const hue = view.getByRole('slider', { name: 'Vertical hue' }) as HTMLInputElement
    expect(hue.getAttribute('aria-orientation')).toBe('vertical')
    hue.focus()
    const arrow = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
    hue.dispatchEvent(arrow)
    // ui-sdk steps the value itself, upward on a vertical slider.
    expect(arrow.defaultPrevented).toBe(true)
    expect(changed).toHaveBeenLastCalledWith(181)
    expect(document.activeElement).toBe(hue)
    changed.mockClear()
    setLocked(true)
    flush()
    fireEvent.input(hue, { target: { value: '240' } })
    const alpha = view.getByRole('slider', { name: 'Readonly alpha' }) as HTMLInputElement
    const blocked = new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })
    alpha.dispatchEvent(blocked)
    expect(blocked.defaultPrevented).toBe(true)
    fireEvent.input(alpha, { target: { value: '90' } })
    expect(changed).not.toHaveBeenCalled()
    expect(alpha.valueAsNumber).toBe(40)
    expect(view.getByRole('slider', { name: 'Fixed alpha' })).toHaveProperty('disabled', true)
  })
})

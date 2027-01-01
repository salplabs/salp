import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { TextureColorPicker } from './TextureColorPicker'

function picker() {
  const [color, setColor] = createSignal('#ff0000')
  const [opacity, setOpacity] = createSignal(75)
  const onColor = vi.fn((value: string) => setColor(value))
  const onOpacity = vi.fn((value: number) => setOpacity(value))
  const view = render(() => (
    <TextureColorPicker
      color={color()}
      opacity={opacity()}
      min={0}
      max={100}
      disabled={false}
      onColor={onColor}
      onOpacity={onOpacity}
    />
  ))
  flush()
  const input = view.getByRole('textbox', { name: 'Color hex value' }) as HTMLInputElement
  input.focus()
  flush()
  return { view, input, color, opacity, onColor, onOpacity }
}

it.each(['0f0', '0f08'])(
  'cancels the shorthand draft %s on Escape without changing color or opacity',
  draft => {
    const f = picker()
    try {
      fireEvent.input(f.input, { target: { value: draft } })
      flush()
      expect(f.onColor).not.toHaveBeenCalled()
      expect(f.onOpacity).not.toHaveBeenCalled()
      fireEvent.keyDown(f.input, { key: 'Escape' })
      flush()
      expect(document.activeElement).not.toBe(f.input)
      expect(f.color()).toBe('#ff0000')
      expect(f.opacity()).toBe(75)
      expect(f.input.value).toBe('#FF0000BF')
      expect(f.onColor).not.toHaveBeenCalled()
      expect(f.onOpacity).not.toHaveBeenCalled()
    } finally {
      f.view.unmount()
    }
  }
)

it.each(['Enter', 'blur'])(
  'still commits the accepted shorthand input on %s after a canceled edit',
  action => {
    const f = picker()
    try {
      fireEvent.input(f.input, { target: { value: '0f0' } })
      flush()
      fireEvent.keyDown(f.input, { key: 'Escape' })
      flush()
      f.onColor.mockClear()
      f.onOpacity.mockClear()
      f.input.focus()
      flush()
      fireEvent.input(f.input, { target: { value: '00f8' } })
      // Accept the input even when submission precedes reactive publication.
      if (action === 'Enter') fireEvent.keyDown(f.input, { key: 'Enter' })
      else f.input.blur()
      flush()
      expect(f.color()).toBe('#0000ff')
      expect(f.opacity()).toBe(53)
      expect(f.onColor).toHaveBeenCalledExactlyOnceWith('#0000ff')
      expect(f.onOpacity).toHaveBeenCalledExactlyOnceWith(53)
    } finally {
      f.view.unmount()
    }
  }
)

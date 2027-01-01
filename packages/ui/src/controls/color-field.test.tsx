import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { ColorField } from './color-field'
it('keeps incomplete hex drafts local and commits valid normalized colors', () => {
  const update = vi.fn()
  const view = render(() => {
    const [value, setValue] = createSignal('#123456')
    return (
      <ColorField
        label="Tint"
        value={value()}
        onValueChange={next => {
          update(next)
          setValue(next)
        }}
      />
    )
  })
  const input = view.getByRole('textbox', { name: 'Tint' }) as HTMLInputElement
  fireEvent.input(input, { target: { value: '#ff' } })
  flush()
  expect(update).not.toHaveBeenCalled()
  expect(input.getAttribute('aria-invalid')).toBe('true')
  fireEvent.input(input, { target: { value: '#abc' } })
  flush()
  expect(update).toHaveBeenCalledExactlyOnceWith('#aabbcc')
  expect(input.value).toBe('#abc')
  fireEvent.blur(input)
  flush()
  expect(input.value).toBe('#aabbcc')
  expect(view.getByLabelText('Tint swatch').getAttribute('aria-hidden')).toBeNull()
})

it('keeps what is typed when the owner passes the same color again', () => {
  const [owner, setOwner] = createSignal({ color: '#123456' })
  const view = render(() => (
    <ColorField label="Tint" value={owner().color} onValueChange={() => {}} />
  ))
  const input = view.getByRole('textbox', { name: 'Tint' }) as HTMLInputElement
  fireEvent.input(input, { target: { value: '#ff' } })
  setOwner({ color: '#123456' })
  flush()
  expect(input.value).toBe('#ff')
  fireEvent.blur(input)
  flush()
  expect(input.value).toBe('#123456')
})

it('retains the alpha channel when the swatch changes RGB', () => {
  const update = vi.fn()
  const [value, setValue] = createSignal('#ff000080')
  update.mockImplementation(setValue)
  const view = render(() => (
    <ColorField label="Particle" alpha value={value()} onValueChange={update} />
  ))
  fireEvent.input(view.getByLabelText('Particle swatch'), { target: { value: '#0000ff' } })
  flush()
  expect(update).toHaveBeenCalledExactlyOnceWith('#0000ff80')
  expect((view.getByRole('textbox', { name: 'Particle' }) as HTMLInputElement).value).toBe(
    '#0000ff80'
  )
})

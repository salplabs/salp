import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { bedrockToCssColor, cssToBedrockColor, ParticleGradient } from './ParticleGradient'

vi.mock('./ParticleExpression', () => ({
  ParticleExpression: (props: { onChange(value: string): void }) => (
    <button onClick={() => props.onChange('variable.test')}>Change interpolant</button>
  )
}))

function fixture(initial: Record<string, unknown>, readOnly = false) {
  const [value, setValue] = createSignal(initial)
  const changed = vi.fn((next: unknown) => setValue(next as Record<string, unknown>))
  const view = render(() => (
    <ParticleGradient
      value={value()}
      label="Color"
      identity="test"
      readOnly={readOnly}
      onChange={changed}
    />
  ))
  return { ...view, value, changed }
}

it('converts between Bedrock alpha-first and CSS alpha-last colors, keeping authored spelling', () => {
  expect(bedrockToCssColor('#80FF0000')).toBe('#ff000080')
  expect(bedrockToCssColor('#00ff00')).toBe('#00ff00ff')
  expect(cssToBedrockColor('#ff000080')).toBe('#80FF0000')
  expect(cssToBedrockColor('#00ff00ff', '#00FF00')).toBe('#00FF00')
  expect(cssToBedrockColor('#00ff00ff', '#00ff00')).toBe('#00ff00')
  expect(cssToBedrockColor('#ff0000ff', '#000000')).toBe('#ff0000')
})

it('rescales authored stop times with the range while retaining normalized positions and unknown fields', () => {
  const view = fixture({
    range: 2,
    gradient: { 0: '#ffffff', 0.5: '#ff0000', 2: '#000000' },
    custom: true
  })
  expect(view.getAllByRole('slider', { name: /Gradient stop at/ })).toHaveLength(3)
  const range = view.getByRole('spinbutton', { name: 'Gradient range' })
  fireEvent.input(range, { target: { value: '4' } })
  fireEvent.keyDown(range, { key: 'Enter' })
  flush()
  expect(view.value()).toEqual({
    range: 4,
    gradient: { 0: '#ffffff', 1: '#ff0000', 4: '#000000' },
    custom: true
  })
})

it('uses the upper array range and preserves evenly spaced array stops when editing range', () => {
  const view = fixture({ range: [0, 4], gradient: ['#ffffff', '#ff0000', '#000000'] })
  expect((view.getByRole('spinbutton', { name: 'Gradient range' }) as HTMLInputElement).value).toBe(
    '4'
  )
  expect(
    view
      .getAllByRole('slider', { name: /Gradient stop at/ })
      .map(handle => handle.getAttribute('aria-valuenow'))
  ).toEqual(['0', '50', '100'])
  const range = view.getByRole('spinbutton', { name: 'Gradient range' })
  fireEvent.input(range, { target: { value: '8' } })
  fireEvent.keyDown(range, { key: 'Enter' })
  flush()
  expect(view.value()).toEqual({ range: 8, gradient: { 0: '#ffffff', 4: '#ff0000', 8: '#000000' } })
})

it('edits the selected stop color and keeps untouched stops verbatim', () => {
  const view = fixture({ range: [0, 4], gradient: { 0: '#ffffff', 4: '#000000' } })
  fireEvent.focus(view.getAllByRole('slider', { name: /Gradient stop at/ })[1]!)
  flush()
  fireEvent.input(view.getByRole('textbox', { name: 'Stop color', exact: true }), {
    target: { value: '#ff0000' }
  })
  flush()
  expect(view.value()).toEqual({ range: 4, gradient: { 0: '#ffffff', 4: '#ff0000' } })
  view.unmount()
  const next = fixture({ range: [0, 4], gradient: { 0: '#ffffff', 4: '#000000' } })
  fireEvent.click(next.getByRole('button', { name: 'Change interpolant' }))
  flush()
  expect(next.value()).toEqual({
    range: 4,
    gradient: { 0: '#ffffff', 4: '#000000' },
    interpolant: 'variable.test'
  })
})

it('moves a stop with the keyboard and removes it with Delete', () => {
  const view = fixture({ gradient: { 0: '#FFFFFFFF', 0.5: '#FFFF0000', 1: '#FF000000' } })
  const middle = view.getAllByRole('slider', { name: /Gradient stop at/ })[1]!
  fireEvent.keyDown(middle, { key: 'ArrowRight', shiftKey: true })
  flush()
  expect(view.value()).toEqual({ gradient: { 0: '#FFFFFFFF', 0.6: '#FFFF0000', 1: '#FF000000' } })
  fireEvent.keyDown(view.getAllByRole('slider', { name: /Gradient stop at/ })[1]!, {
    key: 'Delete'
  })
  flush()
  expect(view.value()).toEqual({ gradient: { 0: '#FFFFFFFF', 1: '#FF000000' } })
})

it('keeps a readonly gradient unchanged', () => {
  const view = fixture({ range: [0, 4], gradient: { 0: '#ffffff', 4: '#000000' } }, true)
  const range = view.getByRole('spinbutton', { name: 'Gradient range' })
  fireEvent.input(range, { target: { value: '8' } })
  fireEvent.keyDown(range, { key: 'Enter' })
  fireEvent.keyDown(view.getAllByRole('slider', { name: /Gradient stop at/ })[0]!, {
    key: 'Delete'
  })
  flush()
  expect(view.changed).not.toHaveBeenCalled()
})

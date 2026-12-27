import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { ValueKindField } from './value-kind-field'

it('opens a strip that offers the kinds, says why one is off and what is written', () => {
  const [open, setOpen] = createSignal(false)
  const onKindChange = vi.fn()
  const refusal = 'Read once, at birth.'
  const view = render(() => (
    <ValueKindField
      label="Speed"
      kind="fixed"
      kinds={[
        { value: 'fixed', label: 'Fixed', icon: 'equal' },
        { value: 'random', label: 'Random', icon: 'dices' },
        { value: 'life', label: 'Over life', icon: 'trending-up', refusal }
      ]}
      onKindChange={onKindChange}
      open={open()}
      onOpenChange={setOpen}
      writes="4"
    >
      <span>fields</span>
    </ValueKindField>
  ))
  expect(view.getByText('fields')).toBeTruthy()
  expect(view.queryByText(refusal)).toBeNull()

  fireEvent.click(view.getByRole('button', { name: 'Speed: Fixed' }))
  flush()
  expect(view.getByText(refusal)).toBeTruthy()
  expect(view.container.querySelector('code')?.textContent).toBe('4')
  const off = view.getByRole('radio', { name: 'Over life' })
  expect(off.matches('[disabled], [aria-disabled="true"]')).toBe(true)
  fireEvent.click(view.getByRole('radio', { name: 'Random' }))
  flush()
  expect(onKindChange).toHaveBeenCalledWith('random')
})

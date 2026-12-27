import { fireEvent, render } from '@solidjs/testing-library'
import { waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { Select } from './controls/select'

it('does not echo selection repairs when fresh option records accompany a controlled value', async () => {
  let updates = 0
  const view = render(() => {
    const [value, setValue] = createSignal('a')
    const options = () => [
      { value: 'a', label: `Animal ${value()}` },
      { value: 'b', label: 'Custom model' }
    ]
    return (
      <Select
        ariaLabel="Body"
        options={options()}
        value={value()}
        onValueChange={next => {
          if (++updates > 10) throw new Error('Selection repair loop')
          setValue(next!)
        }}
      />
    )
  })
  const body = view.getByRole('combobox', { name: 'Body' })
  expect(body.textContent).toBe('Animal a')
  fireEvent.keyDown(body, { key: 'ArrowDown' })
  await waitFor(() => expect(document.querySelector('[role=option]')).toBeTruthy())
  fireEvent.click(document.querySelector('[role=option][data-key=b]')!)
  flush()
  expect(updates).toBe(1)
  expect(body.textContent).toBe('Custom model')
})

it('retains the selected label when controlled option records are repeatedly replaced', () => {
  const [revision, setRevision] = createSignal(0)
  const [value, setValue] = createSignal<string | null>('uv')
  const changed = vi.fn()
  const view = render(() => (
    <Select
      ariaLabel="Texture mapping"
      value={value()}
      options={[
        { value: 'uv', label: `UV texture ${revision()}` },
        { value: 'material', label: `Material ${revision()}` }
      ]}
      onValueChange={next => {
        changed(next)
        setValue(next)
      }}
    />
  ))
  const trigger = view.getByRole('combobox', { name: 'Texture mapping' })
  expect(trigger.textContent).toBe('UV texture 0')
  for (let index = 1; index <= 3; index++) {
    setRevision(index)
    flush()
    expect(trigger.textContent).toBe(`UV texture ${index}`)
  }
  setValue('material')
  setRevision(4)
  flush()
  expect(trigger.textContent).toBe('Material 4')
  expect(changed).not.toHaveBeenCalled()
})

it('shows a controlled label after its asynchronously loaded options arrive', () => {
  const [options, setOptions] = createSignal<readonly { value: string; label: string }[]>([])
  const changed = vi.fn()
  const view = render(() => (
    <Select ariaLabel="Animation clip" value="walk" options={options()} onValueChange={changed} />
  ))
  const trigger = view.getByRole('combobox', { name: 'Animation clip' })
  expect(trigger.textContent).toBe('Select…')
  setOptions([
    { value: 'idle', label: 'Idle' },
    { value: 'walk', label: 'Walk' }
  ])
  flush()
  expect(trigger.textContent).toBe('Walk')
  setOptions([
    { value: 'idle', label: 'Idle' },
    { value: 'walk', label: 'Walking' }
  ])
  flush()
  expect(trigger.textContent).toBe('Walking')
  expect(changed).not.toHaveBeenCalled()
})

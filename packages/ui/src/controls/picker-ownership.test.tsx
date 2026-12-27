import { fireEvent, render } from '@solidjs/testing-library'
import { isControlError } from '../../test/diagnostics'
import { highlightOption } from '../../test/highlight'
import { screen } from '@testing-library/dom'
import { createSignal, flush, OBSERVE, Show } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { Combobox } from './combobox'
import { Select } from './select'
it('mounts lazy choices, accepts fresh option records and keeps reactive values without ownership warnings', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  let show!: (value: boolean) => unknown
  let replace!: (value: number) => unknown
  const view = render(() => {
    const [visible, setVisible] = createSignal(false)
    show = setVisible
    const [version, setVersion] = createSignal(0)
    replace = setVersion
    const [value, setValue] = createSignal<string | null>('one')
    const [query, setQuery] = createSignal('')
    const options = () => [
      { value: 'one', label: `One ${version()}` },
      { value: 'two', label: `Two ${version()}` }
    ]
    return (
      <Show when={visible()}>
        <Combobox
          label="Lazy choice"
          value={value()}
          options={options()}
          onValueChange={setValue}
          query={query()}
          onQueryChange={setQuery}
        />
        <Select label="Same value" options={options()} value={value()} onValueChange={setValue} />
      </Show>
    )
  })
  show(true)
  flush()
  expect((screen.getByRole('combobox', { name: 'Lazy choice' }) as HTMLInputElement).value).toBe(
    'One 0'
  )
  replace(1)
  flush()
  expect((screen.getByRole('combobox', { name: 'Lazy choice' }) as HTMLInputElement).value).toBe(
    'One 1'
  )
  const trigger = screen.getByRole('button', { name: 'Show Lazy choice options' })
  fireEvent.click(trigger)
  flush()
  const option = await screen.findByRole('option', { name: 'Two 1' })
  highlightOption(screen.getByRole('combobox', { name: 'Lazy choice' }), 'Two 1')
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Lazy choice' }), { key: 'Enter' })
  flush()
  expect(screen.getByRole('combobox', { name: 'Same value' }).textContent).toBe('Two 1')
  expect(option.isConnected).toBe(false)
  view.unmount()
  flush()
  expect(capture.events.filter(isControlError)).toEqual([])
  capture.stop()
})

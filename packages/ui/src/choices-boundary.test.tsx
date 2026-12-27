import { fireEvent, render } from '@solidjs/testing-library'
import { isControlError } from '../test/diagnostics'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { Checkbox, Switch } from './controls/choices'

it('synchronizes controlled choices without reactive reads in native change-effect callbacks', () => {
  const capture = OBSERVE!.diagnostics.capture()
  const changed = vi.fn()
  let publish!: (value: { checked: boolean; disabled: boolean; readOnly: boolean }) => unknown
  const view = render(() => {
    const [state, setState] = createSignal({ checked: false, disabled: false, readOnly: false })
    publish = setState
    return (
      <>
        <Checkbox
          label="Remote peer"
          checked={state().checked}
          disabled={state().disabled}
          readOnly={state().readOnly}
          onCheckedChange={changed}
        />
        <Switch
          label="Pause on exceptions"
          checked={state().checked}
          disabled={state().disabled}
          readOnly={state().readOnly}
          onCheckedChange={changed}
        />
      </>
    )
  })
  flush()
  publish({ checked: true, disabled: false, readOnly: false })
  flush()
  expect(view.getByRole('checkbox', { name: 'Remote peer' }).getAttribute('aria-checked')).toBe(
    'true'
  )
  expect(
    view.getByRole('switch', { name: 'Pause on exceptions' }).getAttribute('aria-checked')
  ).toBe('true')
  expect(changed).not.toHaveBeenCalled()
  publish({ checked: true, disabled: false, readOnly: true })
  flush()
  fireEvent.click(view.getByRole('checkbox', { name: 'Remote peer' }))
  expect(changed).not.toHaveBeenCalled()
  publish({ checked: false, disabled: true, readOnly: false })
  flush()
  expect((view.getByRole('checkbox', { name: 'Remote peer' }) as HTMLButtonElement).disabled).toBe(
    true
  )
  view.unmount()
  expect(capture.events.filter(isControlError)).toEqual([])
  capture.stop()
})

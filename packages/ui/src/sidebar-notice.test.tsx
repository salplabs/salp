import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { SidebarNotice } from './sidebar-notice'

it('retains its message/action owners while feedback changes and keeps the action usable', () => {
  const capture = OBSERVE!.diagnostics.capture()
  const mount = vi.fn(),
    retry = vi.fn()
  let update!: (message: string) => unknown
  function Retry() {
    mount('action')
    return <button onClick={retry}>Retry connection</button>
  }
  function Message(props: { value: string }) {
    mount('message')
    return <span>{props.value}</span>
  }
  const view = render(() => {
    const [message, setMessage] = createSignal('Agent unavailable')
    update = setMessage
    return (
      <SidebarNotice tone="danger" actions={<Retry />}>
        <Message value={message()} />
      </SidebarNotice>
    )
  })
  flush()
  const action = view.getByRole('button', { name: 'Retry connection' })
  expect(view.getByRole('alert').textContent).toContain('Agent unavailable')
  update('Checking the agent connection…')
  flush()
  expect(view.getByRole('alert').textContent).toContain('Checking the agent connection…')
  expect(view.getByRole('button', { name: 'Retry connection' })).toBe(action)
  fireEvent.click(action)
  expect(retry).toHaveBeenCalledOnce()
  expect(mount.mock.calls.map(call => call[0])).toEqual(['message', 'action'])
  view.unmount()
  expect(
    capture.events.filter(event =>
      ['STRICT_READ_UNTRACKED', 'NO_OWNER_EFFECT', 'REACTIVE_WRITE_IN_OWNED_SCOPE'].includes(
        event.code
      )
    )
  ).toEqual([])
  capture.stop()
})

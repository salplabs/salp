import { fireEvent, render } from '@solidjs/testing-library'
import { expect, it, vi } from 'vite-plus/test'
import { createWorkbenchHost } from '../runtime/host'
import { ShellTitlebar } from './ShellTitlebar'

it('names the draft builds use and offers the way back to the project', () => {
  const host = createWorkbenchHost()
  const stopTesting = vi.fn()
  const snapshot = host.getSnapshot()
  const state = {
    ...snapshot,
    hasProject: true,
    build: { ...snapshot.build, tested: 'Moth boss' }
  }
  const view = render(() => (
    <ShellTitlebar state={state} host={{ ...host, commands: { ...host.commands, stopTesting } }} />
  ))
  expect(view.getByRole('button', { name: 'Build Moth boss' }).textContent).toContain(
    'Build: Moth boss'
  )
  fireEvent.click(view.getByRole('button', { name: /Stop testing Moth boss/ }))
  expect(stopTesting).toHaveBeenCalledOnce()
})

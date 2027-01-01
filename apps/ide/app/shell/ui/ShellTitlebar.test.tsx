import { fireEvent, render } from '@solidjs/testing-library'
import { expect, it, vi } from 'vite-plus/test'
import { createWorkbenchHost } from '../host.fixture'
import { ShellTitlebar } from './ShellTitlebar'

it('names the draft builds use and offers the way back to the project', () => {
  const host = createWorkbenchHost()
  const runAction = vi.fn()
  const snapshot = host.state
  const state = {
    ...snapshot,
    hasProject: true,
    build: { ...snapshot.build, tested: 'Moth boss' }
  }
  const view = render(() => (
    <ShellTitlebar state={state} commands={{ ...host.commands, runAction }} />
  ))
  expect(view.getByRole('button', { name: 'Build Moth boss' }).textContent).toContain(
    'Build: Moth boss'
  )
  fireEvent.click(view.getByRole('button', { name: /Stop testing Moth boss/ }))
  expect(runAction).toHaveBeenCalledExactlyOnceWith('work.test.stop')
})

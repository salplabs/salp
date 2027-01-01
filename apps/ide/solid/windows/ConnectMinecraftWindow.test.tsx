import { flush } from '@solidjs/signals'
import { createLayoutDialogs } from '~/session/layout'
import { fireEvent, render } from '@solidjs/testing-library'
import { expect, it, vi } from 'vitest'
import { writeClipboardText } from '@salplabs/ui'
import { ConnectMinecraftWindow } from './ConnectMinecraftWindow'
import type { ComponentProps } from 'solid-js'

vi.mock('@salplabs/ui', async original => ({
  ...(await original<typeof import('@salplabs/ui')>()),
  writeClipboardText: vi.fn()
}))
type Session = ComponentProps<typeof ConnectMinecraftWindow>['session']
const reload = {
  close: vi.fn(),
  setPolicy: vi.fn(),
  unlock: vi.fn(),
  setUp: vi.fn(),
  reload: vi.fn()
}
function show(
  overrides: { reaches?: boolean; setup?: string; games?: string[]; status?: object } = {}
) {
  const values = {
    reaches: true,
    setup: 'unknown',
    status: {
      policy: 'smart',
      link: 'waiting',
      minecraft: 0,
      reloadWaits: false,
      needsReload: false,
      canLeave: false
    },
    ...overrides
  }
  const session = {
    shell: {
      dialogs: createLayoutDialogs(),
      minecraftSync: { games: () => overrides.games ?? ['Minecraft'] }
    },
    liveReload: {
      ...reload,
      open: () => true,
      error: () => null,
      reaches: () => values.reaches,
      setup: () => values.setup,
      status: () => values.status
    }
  }
  const view = render(() => <ConnectMinecraftWindow session={session as unknown as Session} />)
  return Object.assign(view, { session })
}

it('shows the one-time setting, the command for an open world and the way to its setting', () => {
  const view = show()
  expect(view.getByText('Attach Debugger on Load')).toBeTruthy()
  expect(view.queryByText(/doesn’t build into Minecraft/)).toBeNull()
  fireEvent.click(view.getByRole('button', { name: /^Copy/ }))
  expect(writeClipboardText).toHaveBeenCalledWith('/script debugger connect localhost 19155')
  fireEvent.click(view.getByRole('button', { name: 'Settings' }))
  expect(reload.close).toHaveBeenCalledOnce()
  flush()
  expect(view.session.shell.dialogs.settingsOpen()).toBe(true)
  expect(view.session.shell.dialogs.settingsSection()).toBe('build#reload-after-builds')
  view.unmount()
})

it('says who is connected and when the port is taken', () => {
  const connected = show({
    status: {
      policy: 'smart',
      link: 'connected',
      minecraft: 1,
      reloadWaits: false,
      needsReload: false,
      canLeave: false
    }
  })
  expect(connected.getByText(/Minecraft is connected\./)).toBeTruthy()
  expect(connected.queryByText(/Attach Debugger on Load/)).toBeNull()
  connected.unmount()
  const taken = show({
    status: {
      policy: 'smart',
      link: 'portInUse',
      minecraft: 0,
      reloadWaits: false,
      needsReload: false,
      canLeave: false
    }
  })
  expect(taken.getByText(/Port 19155 is in use/)).toBeTruthy()
  taken.unmount()
})

it('asks for the passcode Minecraft requires', () => {
  const view = show({
    status: {
      policy: 'smart',
      link: 'passcodeNeeded',
      minecraft: 0,
      reloadWaits: false,
      needsReload: false,
      canLeave: false
    }
  })
  fireEvent.input(view.getByLabelText('Debugger passcode'), { target: { value: 'secret' } })
  fireEvent.click(view.getByRole('button', { name: 'Connect' }))
  expect(reload.unlock).toHaveBeenCalledWith('secret')
  view.unmount()
})

it('starts on Done, not on the settings button before it', async () => {
  const view = show()
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(view.getByRole('button', { name: 'Done' }))
  )
  view.unmount()
})

it('says when the profile’s builds never reach Minecraft', () => {
  const view = show({ reaches: false })
  expect(view.getByText(/doesn’t build into Minecraft/)).toBeTruthy()
  expect(view.queryByText(/Attach Debugger on Load/)).toBeNull()
  view.unmount()
})

it('offers to turn reloading on while it is off', () => {
  const view = show({
    status: {
      policy: 'manual',
      link: 'waiting',
      minecraft: 0,
      reloadWaits: false,
      needsReload: false,
      canLeave: false
    }
  })
  expect(view.getByText('Attach Debugger on Load')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Turn on' }))
  expect(reload.setPolicy).toHaveBeenCalledExactlyOnceWith('ask')
  view.unmount()
})

it('explains and offers the setup, and waits while Minecraft runs', () => {
  const running = show({ setup: 'running', games: ['Minecraft', 'Minecraft Preview'] })
  expect(running.getByText(/Quit Minecraft and Minecraft Preview once/)).toBeTruthy()
  expect(running.queryByRole('button', { name: 'Set up Minecraft' })).toBeNull()
  running.unmount()
  const view = show({ setup: 'needed' })
  expect(
    view.getByText(/Salp turns on “Attach Debugger on Load” and “Enable Client Diagnostics”/)
  ).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Set up Minecraft' }))
  expect(reload.setUp).toHaveBeenCalledOnce()
  view.unmount()
  const done = show({ setup: 'done' })
  expect(done.getByText(/It connects by itself/)).toBeTruthy()
  expect(done.queryByRole('button', { name: 'Set up Minecraft' })).toBeNull()
  done.unmount()
})

it('says when the setup replaces another debugger', () => {
  const view = show({ setup: 'otherDebugger' })
  expect(view.getByText(/This replaces it/)).toBeTruthy()
  expect(view.getByRole('button', { name: 'Set up Minecraft' })).toBeTruthy()
  view.unmount()
})

it('asks before builds reload a world that may not test the project', () => {
  const view = show({
    status: {
      policy: 'smart',
      link: 'confirmWorld',
      minecraft: 1,
      reloadWaits: false,
      needsReload: false,
      canLeave: false
    }
  })
  fireEvent.click(view.getByRole('button', { name: 'Reload this world' }))
  expect(reload.reload).toHaveBeenCalledOnce()
  view.unmount()
})

it('says when Minecraft waits with a reload or refused a passcode', () => {
  const waits = show({
    status: {
      policy: 'smart',
      link: 'connected',
      minecraft: 1,
      reloadWaits: true,
      needsReload: false,
      canLeave: false
    }
  })
  expect(waits.getByText(/Return to Minecraft and the world reloads/)).toBeTruthy()
  waits.unmount()
  const wrong = show({
    status: {
      policy: 'smart',
      link: 'passcodeWrong',
      minecraft: 0,
      reloadWaits: false,
      needsReload: false,
      canLeave: false
    }
  })
  expect(wrong.getByText(/passcode is wrong/)).toBeTruthy()
  expect(wrong.getByLabelText('Debugger passcode')).toBeTruthy()
  wrong.unmount()
})

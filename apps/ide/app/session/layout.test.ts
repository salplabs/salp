import { flush } from '@solidjs/signals'
import { expect, it } from 'vitest'
import { createLayoutDialogs } from './layout'

it('opens the requested command mode and settings section independently', () => {
  const dialogs = createLayoutDialogs()
  dialogs.openCommandBar('commands')
  dialogs.openServerSettings()
  flush()
  expect(dialogs.commandBarOpen()).toBe(true)
  expect(dialogs.commandBarMode()).toBe('commands')
  expect(dialogs.settingsSection()).toBe('dedicated-server')
  expect(dialogs.settingsOpen()).toBe(true)
  dialogs.openCommandBar()
  dialogs.openProfileSettings()
  flush()
  expect(dialogs.commandBarMode()).toBe('quickOpen')
  expect(dialogs.settingsSection()).toBe('build')
})

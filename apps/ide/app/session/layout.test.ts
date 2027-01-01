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

it('keeps the active settings target until close and opens without a target next time', () => {
  const dialogs = createLayoutDialogs()
  dialogs.showSettings('build#reload-after-builds')
  dialogs.openSettings()
  flush()
  expect(dialogs.settingsSection()).toBe('build#reload-after-builds')
  dialogs.closeSettings()
  flush()
  expect(dialogs.settingsOpen()).toBe(false)
  expect(dialogs.settingsSection()).toBeNull()
  dialogs.openSettings()
  flush()
  expect(dialogs.settingsOpen()).toBe(true)
  expect(dialogs.settingsSection()).toBeNull()
})

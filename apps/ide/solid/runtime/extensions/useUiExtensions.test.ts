import { createLifetime } from '~/runtime/owner'
import { createEffect } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import { createUiExtensionHost, useCommands, useWindows } from '@salplabs/ide-extension-api'
import { createActionRegistry } from '../../../app/utils/actions'
import type { UiExtensionDependencies } from '../serviceContracts'
import { useUiExtensions } from './useUiExtensions'

it('adapts live extension commands into canonical search/keybindings and releases only its session ports', async () => {
  const host = createUiExtensionHost(),
    registry = createActionRegistry(),
    showPane = vi.fn()
  host.install(
    {
      id: 'test',
      name: 'Test',
      version: '1',
      contributes: { ui: { path: 'extension.ts' } }
    },
    () => {
      const windows = useWindows()
      useCommands().register({
        id: 'open',
        title: 'Open Test',
        keybind: { key: 'n', primary: true },
        run: () => {
          windows.open('window')
        }
      })
      windows.register({ id: 'window', title: 'Test', render: () => null })
    }
  )
  const scope = createLifetime()
  const page = {
    shell: {
      settingsOpen: false,
      settingsSection: null as string | null,
      hasProject: true,
      ideActions: { registry },
      panels: { hideSidebar: vi.fn() }
    },
    sidebar: { host: { showPane } }
  } satisfies UiExtensionDependencies
  let commands: string[] = []
  scope.run(() => {
    useUiExtensions(page, host)
    createEffect(
      () => registry.list().map(command => command.id),
      next => {
        commands = next
      }
    )
  })
  await host.enable('test')
  await whenSettled()
  expect(commands).toEqual(['extension.test.open'])
  expect(registry.get('extension.test.open')?.defaultKeybind).toEqual({ key: 'n', primary: true })
  const retired = registry.get('extension.test.open')!
  await retired.run?.()
  expect(host.getSnapshot().windows[0]?.open).toBe(true)
  host.disable('test')
  await whenSettled()
  expect(commands).toEqual([])
  await host.enable('test')
  await whenSettled()
  await retired.run?.()
  expect(host.getSnapshot().windows[0]?.open).toBe(false)
  scope.dispose()
  expect(registry.list()).toEqual([])
  expect(host.getSnapshot().extensions[0]?.enabled).toBe(true)
  host.dispose()
})

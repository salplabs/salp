import { createMemo } from '@solidjs/signals'
import { writeClipboardText } from '@salpland/ui'

import type { DeviceDependencies, SettingsDependencies } from '../serviceContracts'
import type {
  DeviceCommands,
  DeviceSnapshot,
  LiveReloadCommands,
  LiveReloadSnapshot
} from '../../windows/deviceContracts'
import { RELOAD_SETTING } from '../../windows/settingsIndex'
import { windowModel } from './model'

export function useNativeDeviceLink(page: DeviceDependencies) {
  const link = page.deviceLink
  const method = page.buildMethod
  const snapshot = createMemo<DeviceSnapshot>(() => ({
    open: link.open(),
    busy: link.busy(),
    error: link.error(),
    status: link.status(),
    choosing: method.choosing(),
    offersMinecraft: ['needed', 'otherDebugger'].includes(page.liveReload.setup() ?? ''),
    replacesDebugger: page.liveReload.setup() === 'otherDebugger',
    games: page.shell.minecraftSync.games()
  }))
  const commands: DeviceCommands = {
    close: () => link.close(),
    stop: () => void link.stop(),
    copy: writeClipboardText,
    chooseMethod: (value, connectMinecraft) => void method.choose(value, connectMinecraft),
    cancelChoice: () => method.cancel()
  }
  return windowModel(snapshot, commands)
}

export function useNativeLiveReload(
  page: DeviceDependencies & Pick<SettingsDependencies, 'shell'>
) {
  const live = page.liveReload
  const snapshot = createMemo<LiveReloadSnapshot>(() => ({
    open: live.open(),
    error: live.error(),
    status: live.status(),
    reaches: live.reaches(),
    setup: live.setup(),
    games: page.shell.minecraftSync.games()
  }))
  const commands: LiveReloadCommands = {
    close: () => live.close(),
    turnOn: () => live.setPolicy('ask'),
    openSettings: () => {
      live.close()
      page.shell.settingsSection = `build#${RELOAD_SETTING}`
      page.shell.settingsOpen = true
    },
    setUp: () => void live.setUp(),
    reload: () => void live.reload(),
    unlock: passcode => live.unlock(passcode),
    copy: writeClipboardText
  }
  return windowModel(snapshot, commands)
}

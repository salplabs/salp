import { live } from '../live'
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
  const state: DeviceSnapshot = live({
    open: () => link.open(),
    busy: () => link.busy(),
    error: () => link.error(),
    status: () => link.status(),
    choosing: () => method.choosing(),
    offersMinecraft: () => ['needed', 'otherDebugger'].includes(page.liveReload.setup() ?? ''),
    replacesDebugger: () => page.liveReload.setup() === 'otherDebugger',
    games: () => page.shell.minecraftSync.games()
  })
  const commands: DeviceCommands = {
    close: () => link.close(),
    stop: () => void link.stop(),
    copy: writeClipboardText,
    chooseMethod: (value, connectMinecraft) => void method.choose(value, connectMinecraft),
    cancelChoice: () => method.cancel()
  }
  return windowModel(state, commands)
}

export function useNativeLiveReload(
  page: DeviceDependencies & Pick<SettingsDependencies, 'shell'>
) {
  const reloading = page.liveReload
  const state: LiveReloadSnapshot = live({
    open: () => reloading.open(),
    error: () => reloading.error(),
    status: () => reloading.status(),
    reaches: () => reloading.reaches(),
    setup: () => reloading.setup(),
    games: () => page.shell.minecraftSync.games()
  })
  const commands: LiveReloadCommands = {
    close: () => reloading.close(),
    turnOn: () => reloading.setPolicy('ask'),
    openSettings: () => {
      reloading.close()
      page.shell.settingsSection = `build#${RELOAD_SETTING}`
      page.shell.settingsOpen = true
    },
    setUp: () => void reloading.setUp(),
    reload: () => void reloading.reload(),
    unlock: passcode => reloading.unlock(passcode),
    copy: writeClipboardText
  }
  return windowModel(state, commands)
}

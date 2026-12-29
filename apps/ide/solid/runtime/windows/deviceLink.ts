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
  const state: DeviceSnapshot = {
    get open() {
      return link.open()
    },
    get busy() {
      return link.busy()
    },
    get error() {
      return link.error()
    },
    get status() {
      return link.status()
    },
    get choosing() {
      return method.choosing()
    },
    get offersMinecraft() {
      return ['needed', 'otherDebugger'].includes(page.liveReload.setup() ?? '')
    },
    get replacesDebugger() {
      return page.liveReload.setup() === 'otherDebugger'
    },
    get games() {
      return page.shell.minecraftSync.games()
    }
  }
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
  const live = page.liveReload
  const state: LiveReloadSnapshot = {
    get open() {
      return live.open()
    },
    get error() {
      return live.error()
    },
    get status() {
      return live.status()
    },
    get reaches() {
      return live.reaches()
    },
    get setup() {
      return live.setup()
    },
    get games() {
      return page.shell.minecraftSync.games()
    }
  }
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
  return windowModel(state, commands)
}

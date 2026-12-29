import type { ExportDependencies } from '../serviceContracts'
import type { ExportCommands, ExportSnapshot } from '../../windows/exportContracts'
import { windowModel } from './model'

export function useNativeExport(page: ExportDependencies) {
  const dialog = page.exportDialog
  const state: ExportSnapshot = {
    get open() {
      return dialog.open
    },
    get busy() {
      return dialog.busy
    },
    get error() {
      return dialog.error
    },
    get packs() {
      return dialog.packs
    },
    get worlds() {
      return dialog.worlds
    },
    get worldDiscovery() {
      return dialog.worldDiscovery
    },
    get channels() {
      return dialog.channels
    }
  }
  const commands: ExportCommands = {
    close() {
      if (!dialog.busy) dialog.open = false
    },
    export(input) {
      if (!dialog.busy && dialog.open) void dialog.run(input)
    }
  }
  return windowModel(state, commands)
}

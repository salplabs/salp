import { createMemo } from '@solidjs/signals'

import type { ExportDependencies } from '../serviceContracts'
import type { ExportCommands, ExportSnapshot } from '../../windows/exportContracts'
import { windowModel } from './model'

export function useNativeExport(page: ExportDependencies) {
  const dialog = page.exportDialog
  const snapshot = createMemo<ExportSnapshot>(() => ({
    open: dialog.open,
    busy: dialog.busy,
    error: dialog.error,
    packs: [...dialog.packs],
    worlds: dialog.worlds.map(world => ({ ...world })),
    worldDiscovery: dialog.worldDiscovery,
    channels: { ...dialog.channels }
  }))
  const commands: ExportCommands = {
    close() {
      if (!dialog.busy) dialog.open = false
    },
    export(input) {
      if (!dialog.busy && dialog.open) void dialog.run(input)
    }
  }
  return windowModel(snapshot, commands)
}

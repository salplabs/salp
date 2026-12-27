/**
 * Single activation root that owns TabHost (and thus the editor resource
 * registry) plus explorer/voxel clipboards. Native controllers observe this object
 * instead of constructing hosts ad hoc or reaching for module-level singletons.
 */
import { TabHost } from '~/workbench/editor/tabHost'
import type { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { releaseAll } from '../resources/resourceOwnership'
import { createExplorerClipboardStore } from '~/utils/explorerClipboard'
import { createVoxelClipboardStore, type VoxelClipboardStore } from '~/shared/voxelClipboardModel'

export type IdeActivation = {
  readonly tabHost: TabHost
  readonly resources: EditorResourceRegistry
  readonly explorerClipboard: ReturnType<typeof createExplorerClipboardStore>
  readonly voxelClipboard: VoxelClipboardStore
  dispose: () => Promise<void>
}

export function createIdeActivation(options?: {
  tabHost?: TabHost
  explorerClipboard?: ReturnType<typeof createExplorerClipboardStore>
  voxelClipboard?: VoxelClipboardStore
}): IdeActivation {
  const tabHost = options?.tabHost ?? new TabHost()
  const explorerClipboard = options?.explorerClipboard ?? createExplorerClipboardStore()
  const voxelClipboard = options?.voxelClipboard ?? createVoxelClipboardStore()
  return {
    tabHost,
    resources: tabHost.resources,
    explorerClipboard,
    voxelClipboard,
    async dispose() {
      const failures: unknown[] = []
      try {
        await tabHost.clear()
      } catch (cause) {
        failures.push(cause)
      }
      try {
        releaseAll([
          { release: () => explorerClipboard.clear() },
          { release: () => voxelClipboard.clear() }
        ])
      } catch (cause) {
        failures.push(cause)
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length) throw new AggregateError(failures, 'Could not dispose IDE activation')
    }
  }
}

import type { StoreSetter } from '@solidjs/signals'
import type { StudioReadCell } from '../../studio/runtime/types'
import { PartialVoxelEditError, type VoxelStudioSource } from './studioSource'
import type { StudioPersistedState } from './studioState'
import { CellMap } from './cellMap'
import {
  blockKey,
  cloneBlock,
  isAirBlock,
  sameBlock,
  type StudioBlock,
  type StudioEdit
} from './studioTypes'

/** One ordered mutation queue per view; canonical sources own the actual history. */
export function createVoxelEditQueue(options: {
  source: VoxelStudioSource
  persisted: StudioPersistedState
  snapshotState(): StudioPersistedState
  updatePersisted: StoreSetter<StudioPersistedState>
  editable: StudioReadCell<boolean>
  setBusy(busy: boolean): void
  notify(message: string, tone?: 'info' | 'error'): void
  updateHover(): void
}) {
  const { source, persisted, updatePersisted, editable, setBusy, notify, updateHover } = options
  const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
  let commitTail: Promise<unknown> = Promise.resolve()
  function recordHistory(label: string, count: number) {
    updatePersisted(draft => {
      const history = draft.history
      history.entries.splice(history.index)
      history.entries.push({ label, count })
      if (history.entries.length > 200) history.entries.splice(0, history.entries.length - 200)
      history.index = history.entries.length
    })
  }

  function rememberRecent(block: StudioBlock | null) {
    if (!block || isAirBlock(block)) return
    const key = blockKey(block)
    updatePersisted(draft => {
      draft.recent = [
        cloneBlock(block),
        ...persisted.recent.filter(entry => blockKey(entry) !== key)
      ].slice(0, 24)
    })
  }

  function enqueueMutation<T>(run: () => Promise<T>): Promise<T> {
    const result = commitTail.then(run, run)
    commitTail = result.catch(() => undefined)
    return result
  }

  /** Apply edits as one undoable step after dropping no-op writes. */
  function commit(edits: StudioEdit[], label: string, operation?: 'move'): Promise<number> {
    const run = async () => {
      if (!editable()) {
        notify('This document is read-only or still loading.', 'error')
        return 0
      }
      const unique = new CellMap<StudioEdit>()
      for (const edit of edits) {
        if (!source.canEdit(edit)) {
          if (operation !== 'move') continue
          notify('The editable area changed before the move could finish.', 'error')
          return 0
        }
        unique.set(edit, edit)
      }
      // World blockAt reads surface picks, so a missing pick may be buried
      // terrain. The world adapter filters no-ops using full-volume reads.
      const changed = unique.values.filter(edit => {
        if (edit.voxelData !== undefined) return true
        if (source.kind === 'world') return true
        const current = source.blockAt(edit)
        return edit.block ? !sameBlock(current, edit.block) : !isAirBlock(current)
      })
      if (!changed.length) return 0
      setBusy(true)
      const historyGeneration = source.historyEpoch?.() ?? 0
      try {
        const count = await (operation ? source.apply(changed, operation) : source.apply(changed))
        if (count > 0 && historyGeneration === (source.historyEpoch?.() ?? 0)) {
          recordHistory(label, count)
          const placed = changed.find(edit => edit.block)?.block ?? null
          rememberRecent(placed)
          if (count > 1) notify(`${label} · ${count.toLocaleString()} blocks`)
        }
        return count
      } catch (cause) {
        notify(errorMessage(cause), 'error')
        if (
          cause instanceof PartialVoxelEditError &&
          historyGeneration === (source.historyEpoch?.() ?? 0)
        ) {
          recordHistory(label, cause.changed)
          return cause.changed
        }
        return 0
      } finally {
        setBusy(false)
        updateHover()
      }
    }
    return enqueueMutation(run)
  }

  function replayFailed(cause: unknown, direction: 'undo' | 'redo', epoch: number) {
    notify(errorMessage(cause), 'error')
    if (!(cause instanceof PartialVoxelEditError) || epoch !== (source.historyEpoch?.() ?? 0))
      return
    updatePersisted(draft => {
      const history = draft.history
      const index = direction === 'undo' ? history.index - 1 : history.index
      const entry = history.entries[index]
      if (!entry) return
      entry.count -= cause.changed
      history.entries.splice(history.index, 0, { label: entry.label, count: cause.changed })
      if (direction === 'redo') history.index++
    })
  }

  function undo() {
    return enqueueMutation(async () => {
      if (!source.canUndo()) return
      const epoch = source.historyEpoch?.() ?? 0
      setBusy(true)
      try {
        if (await source.undo()) {
          updatePersisted(draft => {
            draft.history.index = Math.max(0, draft.history.index - 1)
          })
          const entry =
            options.snapshotState().history.entries[options.snapshotState().history.index]
          notify(`Undid ${entry?.label ?? 'edit'}`)
        }
      } catch (cause) {
        replayFailed(cause, 'undo', epoch)
      } finally {
        setBusy(false)
        updateHover()
      }
    })
  }

  function redo() {
    return enqueueMutation(async () => {
      if (!source.canRedo()) return
      const epoch = source.historyEpoch?.() ?? 0
      setBusy(true)
      try {
        if (await source.redo()) {
          const entry =
            options.snapshotState().history.entries[options.snapshotState().history.index]
          updatePersisted(draft => {
            draft.history.index = Math.min(draft.history.entries.length, draft.history.index + 1)
          })
          notify(`Redid ${entry?.label ?? 'edit'}`)
        }
      } catch (cause) {
        replayFailed(cause, 'redo', epoch)
      } finally {
        setBusy(false)
        updateHover()
      }
    })
  }

  /** Step through history until `index` entries are applied. */
  async function jumpHistory(index: number) {
    let guard = 256
    while (options.snapshotState().history.index > index && source.canUndo() && guard--) {
      const before = options.snapshotState().history.index
      await undo()
      if (options.snapshotState().history.index === before) break
    }
    while (options.snapshotState().history.index < index && source.canRedo() && guard--) {
      const before = options.snapshotState().history
      await redo()
      const after = options.snapshotState().history
      // A partial redo splits the entry. The requested index no longer names the same edit.
      if (after.index === before.index || after.entries.length !== before.entries.length) break
    }
  }

  return {
    commit,
    undo,
    redo,
    jumpHistory,
    rememberRecent,
    flush: async () => {
      await commitTail
    }
  }
}

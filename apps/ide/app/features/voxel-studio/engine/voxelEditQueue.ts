import { PartialVoxelEditError, type VoxelStudioSource } from './studioSource'
import { CellMap } from './cellMap'
import { isAirBlock, sameBlock, type StudioBlock, type StudioEdit } from './studioTypes'

/** One ordered mutation queue per view; canonical sources own the actual history. */
export function createVoxelEditQueue(options: {
  source: Pick<
    VoxelStudioSource,
    | 'editable'
    | 'canEdit'
    | 'kind'
    | 'blockAt'
    | 'apply'
    | 'history'
    | 'historyGeneration'
    | 'canUndo'
    | 'canRedo'
    | 'undo'
    | 'redo'
  >
  rememberRecent(block: StudioBlock | null): void
  setBusy(busy: boolean): void
  notify(message: string, tone?: 'info' | 'error'): void
  updateHover(): void
}) {
  const { source, setBusy, notify, updateHover, rememberRecent } = options
  const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
  let commitTail: Promise<unknown> = Promise.resolve()
  const generation = source.historyGeneration

  function enqueueMutation<T>(run: () => Promise<T>): Promise<T> {
    const result = commitTail.then(run, run)
    commitTail = result.catch(() => undefined)
    return result
  }

  /** Apply edits as one undoable step after dropping no-op writes. */
  function commit(
    edits: StudioEdit[],
    label: string,
    operation?: 'move' | 'place'
  ): Promise<number> {
    const run = async () => {
      if (!source.editable()) {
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
      const historyGeneration = generation?.now
      try {
        const count = await source.apply(changed, operation, label)
        if (count > 0 && historyGeneration === generation?.now) {
          const placed = changed.find(edit => edit.block)?.block ?? null
          rememberRecent(placed)
          if (count > 1) notify(`${label} · ${count.toLocaleString()} blocks`)
        }
        return count
      } catch (cause) {
        notify(errorMessage(cause), 'error')
        if (cause instanceof PartialVoxelEditError && historyGeneration === generation?.now) {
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

  async function replay(direction: 'undo' | 'redo') {
    const undo = direction === 'undo'
    if (!(undo ? source.canUndo() : source.canRedo())) return false
    const { entries, index } = source.history()
    const entry = entries[undo ? index - 1 : index]
    setBusy(true)
    try {
      if (!(await source[direction]())) return false
      notify(`${undo ? 'Undid' : 'Redid'} ${entry?.label ?? 'edit'}`)
      return true
    } catch (cause) {
      // A partial replay splits the step and changes what the target index means.
      notify(errorMessage(cause), 'error')
      return false
    } finally {
      setBusy(false)
      updateHover()
    }
  }

  function jumpHistory(target: number) {
    return enqueueMutation(async () => {
      let index = source.history().index
      while (index !== target) {
        const direction = index > target ? 'undo' : 'redo'
        if (!(await replay(direction))) break
        const next = source.history().index
        if (next !== index + (direction === 'undo' ? -1 : 1)) break
        index = next
      }
    })
  }

  return {
    commit,
    undo: () =>
      enqueueMutation(async () => {
        await replay('undo')
      }),
    redo: () =>
      enqueueMutation(async () => {
        await replay('redo')
      }),
    jumpHistory,
    flush: async () => {
      await commitTail
    }
  }
}

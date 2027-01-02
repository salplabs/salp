import { createSignal } from '@solidjs/signals'
import { MAX_WORLD_EDITS_PER_REQUEST } from '@salplabs/protocol'
import type { WorldBlockEditInput, WorldDimension } from '@salplabs/ide-runtime/protocol'
import { readWorldColumns, worldVoxelData } from '~/features/world/worldColumns'
import type { WorldLoadEpoch, WorldPreviewResource } from '~/features/world/worldResource'
import { PartialVoxelEditError, type StudioHistoryEntry } from '../engine/studioSource'
import {
  cloneBlock,
  isAirBlock,
  sameBlock,
  type StudioBlock,
  type StudioEdit
} from '../engine/studioTypes'

const EDIT_BATCH = MAX_WORLD_EDITS_PER_REQUEST

type HistoryEntry = {
  row: StudioHistoryEntry & { count: number }
  dimension: WorldDimension
  forward: StudioEdit[]
  inverse: StudioEdit[]
  operation?: 'move'
}
export type EditContext = {
  resource: WorldPreviewResource
  dimension: WorldDimension
  generation: number
  epoch: WorldLoadEpoch | undefined
}

function historyBlock(block: WorldBlockEditInput['block']): StudioBlock | null {
  if (!block || (block.name === 'minecraft:air' && !block.paletteNbt)) return null
  return cloneBlock(block as StudioBlock)
}

/** Clones each distinct block object once; the edits of one call share the copies. */
function sharedCloneBlock(): (block: StudioBlock) => StudioBlock {
  const clones = new Map<StudioBlock, StudioBlock>()
  return block => {
    let clone = clones.get(block)
    if (!clone) clones.set(block, (clone = cloneBlock(block)))
    return clone
  }
}

export function createWorldEdits(options: {
  dimension(): WorldDimension
  editContext(): EditContext | null
  isCurrent(context: EditContext): boolean
  refresh(edits: StudioEdit[], context: EditContext): Promise<void>
}) {
  const { editContext, isCurrent } = options
  const undoStack = [] as HistoryEntry[]
  const redoStack = [] as HistoryEntry[]
  const [historyState, publishHistory] = createSignal({ undo: 0, redo: 0 })
  const notifyHistory = () => publishHistory({ undo: undoStack.length, redo: redoStack.length })

  function clear() {
    undoStack.length = 0
    redoStack.length = 0
    notifyHistory()
  }

  function recover(resource: WorldPreviewResource, dimension: WorldDimension) {
    const recovered = resource.takeRecoveredEdits?.(dimension) ?? []
    if (recovered.length) {
      const toEdit = (edit: WorldBlockEditInput): StudioEdit => ({
        x: edit.x,
        y: edit.y,
        z: edit.z,
        block: historyBlock(edit.block),
        voxelData: edit.voxelData ?? {}
      })
      undoStack.push({
        row: { label: 'Recovered edits', count: recovered.length },
        dimension: dimension,
        forward: recovered.map(cell => toEdit(cell.after)),
        inverse: recovered.map(cell => toEdit(cell.before))
      })
    }
    notifyHistory()
  }

  /**
   * Exact previous blocks for undo, including blocks hidden in terrain. The
   * result lines up with `edits`.
   */
  async function previousBlocks(edits: StudioEdit[], context: EditContext): Promise<StudioEdit[]> {
    const { resource, dimension } = context
    const result: StudioEdit[] = new Array(edits.length)
    await readWorldColumns(
      resource,
      edits,
      dimension,
      historyBlock,
      (index, palette, read, offset) => {
        const edit = edits[index]!
        const voxelData = worldVoxelData(read, offset)
        result[index] = {
          x: edit.x,
          y: edit.y,
          z: edit.z,
          block: palette[read.indices[offset] ?? 0] ?? null,
          ...(edit.voxelData || voxelData ? { voxelData: voxelData ?? {} } : {})
        }
      }
    )
    return result
  }

  async function write(
    edits: StudioEdit[],
    context: EditContext,
    rollback: StudioEdit[] | undefined,
    staged: (accepted: number, changed: number) => void
  ): Promise<number> {
    const { resource, dimension } = context
    if (!edits.length) return 0
    let changed = 0
    let failure: PartialVoxelEditError | undefined
    const clone = sharedCloneBlock()
    const writeBatch = (cells: StudioEdit[], start: number) => {
      const batch: WorldBlockEditInput[] = cells.slice(start, start + EDIT_BATCH).map(edit =>
        edit.block
          ? {
              x: edit.x,
              y: edit.y,
              z: edit.z,
              block: clone(edit.block),
              ...(edit.voxelData ? { voxelData: edit.voxelData } : {})
            }
          : {
              x: edit.x,
              y: edit.y,
              z: edit.z,
              erase: true,
              ...(edit.voxelData ? { voxelData: edit.voxelData } : {})
            }
      )
      return resource.applyEdits(batch, dimension)
    }
    const counts: number[] = []
    for (let start = 0; start < edits.length; start += EDIT_BATCH) {
      try {
        const summary = await writeBatch(edits, start)
        changed += summary.voxelsChanged
        if (rollback) counts.push(summary.voxelsChanged)
      } catch (cause) {
        if (!changed) throw cause
        let reason = cause
        if (rollback) {
          // Restore from the end so even a failed rollback leaves an undoable prefix.
          while (start > 0) {
            try {
              await writeBatch(rollback, start - EDIT_BATCH)
            } catch (error) {
              reason = new Error(`The move failed and could not be fully restored. ${error}`, {
                cause
              })
              break
            }
            start -= EDIT_BATCH
            changed -= counts.pop()!
          }
          if (!changed) throw cause
        }
        edits = edits.slice(0, start)
        failure = new PartialVoxelEditError(changed, reason)
        break
      }
    }
    if (!isCurrent(context)) {
      if (failure) throw failure
      return changed
    }
    // A mesh request cannot roll back a write the session has already accepted.
    if (changed) staged(edits.length, changed)
    await options.refresh(edits, context)
    if (failure) throw failure
    return changed
  }

  async function apply(
    edits: StudioEdit[],
    operation?: 'move' | 'place',
    label = 'Edit'
  ): Promise<number> {
    const context = editContext()
    if (!context || !edits.length) return 0
    const previous = await previousBlocks(edits, context)
    if (!isCurrent(context)) return 0
    const forward: StudioEdit[] = []
    const inverse: StudioEdit[] = []
    for (let index = 0; index < edits.length; index++) {
      const edit = edits[index]!
      const before = previous[index]!
      // Surface picks can miss buried blocks even in a loaded column.
      if (operation === 'place' && !isAirBlock(before.block)) continue
      // Replacing a chest/sign removes its block entity, while entities
      // standing in the cell survive ordinary block painting.
      if (
        edit.voxelData === undefined &&
        before.voxelData?.positionData &&
        before.block?.name !== edit.block?.name
      ) {
        const { entities, secondaryBlock } = before.voxelData
        forward.push({
          ...edit,
          voxelData: {
            ...(entities ? { entities } : {}),
            ...(secondaryBlock ? { secondaryBlock } : {})
          }
        })
      } else if (edit.voxelData !== undefined || !sameBlock(before.block, edit.block)) {
        forward.push(edit)
      } else continue
      inverse.push(before)
    }
    if (forward.length > EDIT_BATCH) {
      // Rust allocates identities for one request. Keep every transformed actor
      // in the first request, including on redo, without copying the selection.
      let actors = 0
      for (let i = 0; i < forward.length; i++) {
        const data = forward[i]!.voxelData
        if (!data?.transform || !data.entities?.length) continue
        if (actors === EDIT_BATCH)
          throw new Error('Too many cells contain entities to paste their links together.')
        for (const cells of [forward, inverse]) {
          const earlier = cells[actors]!
          cells[actors] = cells[i]!
          cells[i] = earlier
        }
        actors++
      }
    }
    const move = operation === 'move' ? operation : undefined
    const changed = await write(forward, context, move && inverse, (accepted, count) => {
      forward.length = inverse.length = accepted
      undoStack.push({
        row: { label, count },
        dimension: context.dimension,
        forward,
        inverse,
        operation: move
      })
      if (undoStack.length > 128) undoStack.shift()
      redoStack.length = 0
      notifyHistory()
    })
    return isCurrent(context) ? changed : 0
  }

  async function replay(
    from: HistoryEntry[],
    to: HistoryEntry[],
    direction: 'undo' | 'redo'
  ): Promise<boolean> {
    const entry = from[from.length - 1]
    const context = editContext()
    if (!context || !entry || entry.dimension !== context.dimension) return false
    from.pop()
    try {
      const undo = direction === 'undo'
      const rollback = entry.operation && (undo ? entry.forward : entry.inverse)
      await write(undo ? entry.inverse : entry.forward, context, rollback, (accepted, count) => {
        if (accepted === entry.forward.length) return
        // Only the prefix crossed the history cursor. Leave the suffix for retry.
        const { label } = entry.row
        entry.row = { label, count: entry.row.count - count }
        to.push({
          row: { label, count },
          dimension: entry.dimension,
          operation: entry.operation,
          forward: entry.forward.splice(0, accepted),
          inverse: entry.inverse.splice(0, accepted)
        })
      })
      if (!isCurrent(context)) return false
      to.push(entry)
      notifyHistory()
      return true
    } catch (cause) {
      if (isCurrent(context)) {
        from.push(entry)
        notifyHistory()
      }
      throw cause
    }
  }

  return {
    clear,
    recover,
    apply,
    undo: () => replay(undoStack, redoStack, 'undo'),
    redo: () => replay(redoStack, undoStack, 'redo'),
    history() {
      void historyState()
      const entries = undoStack.map(step => step.row)
      for (let i = redoStack.length - 1; i >= 0; i--) entries.push(redoStack[i]!.row)
      return { index: undoStack.length, entries }
    },
    canUndo: () => {
      void historyState()
      return undoStack[undoStack.length - 1]?.dimension === options.dimension()
    },
    canRedo: () => {
      void historyState()
      return redoStack[redoStack.length - 1]?.dimension === options.dimension()
    }
  }
}

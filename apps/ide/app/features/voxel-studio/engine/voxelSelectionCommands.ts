import type { Accessor, Setter } from '@solidjs/signals'
import type { VoxelClipboard, VoxelClipboardBinding } from '~/shared/voxelClipboardModel'
import type { BuilderTransform } from '~/features/shared/voxelBuilderTransforms'
import type { StudioReadCell } from '../../studio/runtime/types'
import type { VoxelStudioSource } from './studioSource'
import type { StudioPersistedState, StudioPlacement } from './studioState'
import type { StudioTool } from '../tools/toolTypes'
import { OperationTooLargeError } from './shapes'
import {
  clipboardFromCells,
  fillEdits,
  hollowEdits,
  placementEdits,
  replaceEdits,
  stackEdits,
  transformClipboard,
  wallEdits,
  type ReadCell
} from './selectionOps'
import {
  boxSize,
  boxVolume,
  cellKey,
  type Box,
  type Cell,
  type StudioBlock,
  type StudioEdit
} from './studioTypes'

/** Selection commands borrow one edit queue and one activation-scoped clipboard. */
export function createVoxelSelectionCommands(options: {
  source: VoxelStudioSource
  persisted: StudioPersistedState
  snapshotState(): StudioPersistedState
  activeBlock: StudioReadCell<StudioBlock | null>
  placement: Accessor<StudioPlacement | null>
  setPlacement: Setter<StudioPlacement | null>
  writeHint: Setter<string | null>
  clipboard: VoxelClipboardBinding
  commit(edits: StudioEdit[], label: string, operation?: 'move'): Promise<number>
  notify(message: string, tone?: 'info' | 'error'): void
  tool(): StudioTool
  targetCell(): Cell
  lastPointer(): PointerEvent | null
  followPointer(event: PointerEvent, placement?: StudioPlacement): void
  setSelection(box: Box | null): void
}) {
  const { source, activeBlock, placement, setPlacement, writeHint, commit, notify, setSelection } =
    options
  const { readVoxelClipboard, writeVoxelClipboard } = options.clipboard
  const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
  async function readSelection(): Promise<{ box: Box; cells: ReadCell[] } | null> {
    const box = options.snapshotState().selection
    if (!box) {
      notify('Select a region first (M).', 'error')
      return null
    }
    if (boxVolume(box) > 1_000_000) {
      notify('The selection is too large to read at once.', 'error')
      return null
    }
    try {
      return { box, cells: await source.readBox(box) }
    } catch (cause) {
      notify(errorMessage(cause), 'error')
      return null
    }
  }

  async function run(action: () => Promise<unknown>) {
    try {
      await action()
    } catch (cause) {
      notify(cause instanceof OperationTooLargeError ? cause.message : errorMessage(cause), 'error')
    }
  }

  const selectionOps = {
    fill: (block: StudioBlock | null = activeBlock()) =>
      run(async () => {
        const box = options.snapshotState().selection
        if (!box) return notify('Select a region first (M).', 'error')
        if (!block) return notify('Choose a block first.', 'error')
        await commit(fillEdits(box, block), 'Fill selection')
      }),
    clear: () =>
      run(async () => {
        const box = options.snapshotState().selection
        if (!box) return notify('Select a region first (M).', 'error')
        await commit(
          fillEdits(box, null).map(edit => ({ ...edit, voxelData: {} })),
          'Delete'
        )
      }),
    replace: (from: StudioBlock | null, to: StudioBlock | null = activeBlock()) =>
      run(async () => {
        const read = await readSelection()
        if (!read) return
        await commit(replaceEdits(read.cells, from, to), 'Replace')
      }),
    hollow: () =>
      run(async () => {
        const box = options.snapshotState().selection
        if (!box) return notify('Select a region first (M).', 'error')
        await commit(hollowEdits(box), 'Hollow')
      }),
    walls: () =>
      run(async () => {
        const box = options.snapshotState().selection
        if (!box) return notify('Select a region first (M).', 'error')
        const block = activeBlock()
        if (!block) return notify('Choose a block first.', 'error')
        await commit(wallEdits(box, block), 'Walls')
      }),
    stack: (direction: Cell, count: number) =>
      run(async () => {
        const read = await readSelection()
        if (!read) return
        const edits = stackEdits(
          read.cells,
          read.box,
          direction,
          Math.max(1, Math.min(64, count)),
          options.snapshotState().options.paste.includeAir
        )
        await commit(edits, `Stack ×${count}`)
      })
  }

  async function copySelection(): Promise<boolean> {
    const read = await readSelection()
    if (!read) return false
    writeVoxelClipboard(clipboardFromCells(read.cells, read.box))
    const size = boxSize(read.box)
    notify(`Copied ${size.x} × ${size.y} × ${size.z}`)
    return true
  }

  async function cutSelection(): Promise<boolean> {
    if (!(await copySelection())) return false
    await selectionOps.clear()
    return true
  }

  function startPlacement(
    clipboard: VoxelClipboard,
    label: string,
    settings: { anchor?: Cell; clear?: Box | null; follow?: boolean } = {}
  ) {
    options.tool().cancel?.()
    const anchor = settings.anchor ?? options.snapshotState().selection?.min ?? options.targetCell()
    const placed: StudioPlacement = {
      clipboard,
      anchor: { ...anchor },
      follow: settings.follow ?? true,
      label,
      clear: settings.clear ?? null
    }
    setPlacement(placed)
    const pointer = options.lastPointer()
    if (pointer) options.followPointer(pointer, placed)
  }

  async function pasteClipboard(): Promise<boolean> {
    const clipboard = readVoxelClipboard()
    if (!clipboard?.blocks.length) {
      notify('The clipboard is empty. Select a region and copy it first.', 'error')
      return false
    }
    startPlacement(clipboard, 'Paste')
    return true
  }

  async function moveSelection() {
    const read = await readSelection()
    if (!read) return
    startPlacement(clipboardFromCells(read.cells, read.box), 'Move', {
      anchor: read.box.min,
      clear: read.box,
      follow: false
    })
  }

  async function duplicateSelection() {
    const read = await readSelection()
    if (!read) return
    startPlacement(clipboardFromCells(read.cells, read.box), 'Duplicate', {
      anchor: read.box.min,
      follow: true
    })
  }

  function transformPlacement(transform: BuilderTransform) {
    const current = placement()
    if (!current) return
    setPlacement({ ...current, clipboard: transformClipboard(current.clipboard, transform) })
  }

  function nudgePlacement(delta: Cell) {
    const current = placement()
    if (!current) return
    setPlacement({
      ...current,
      follow: false,
      anchor: {
        x: current.anchor.x + delta.x,
        y: current.anchor.y + delta.y,
        z: current.anchor.z + delta.z
      }
    })
  }

  async function commitPlacement(keep = false) {
    const current = placement()
    if (!current) return
    const edits = placementEdits(
      current.clipboard,
      current.anchor,
      options.snapshotState().options.paste.includeAir
    )
    if (current.clear) {
      // Reverse twice to prepend the clears without shifting every edit for each cell.
      edits.reverse()
      const written = new Set(edits.map(edit => cellKey(edit)))
      for (let x = current.clear.min.x; x <= current.clear.max.x; x++) {
        for (let y = current.clear.min.y; y <= current.clear.max.y; y++) {
          for (let z = current.clear.min.z; z <= current.clear.max.z; z++) {
            if (!written.has(`${x},${y},${z}`)) edits.push({ x, y, z, block: null, voxelData: {} })
          }
        }
      }
      edits.reverse()
    }
    if (current.clear && edits.some(edit => !source.canEdit(edit))) {
      notify('The whole move must fit inside the editable area.', 'error')
      return
    }
    const outside = current.clear ? 0 : edits.filter(edit => !source.canEdit(edit)).length
    if (!keep) {
      setPlacement(null)
      writeHint(null)
    }
    const size = current.clipboard.size
    setSelection({
      min: { ...current.anchor },
      max: {
        x: current.anchor.x + size.x - 1,
        y: current.anchor.y + size.y - 1,
        z: current.anchor.z + size.z - 1
      }
    })
    await commit(edits, current.label, current.clear ? 'move' : undefined)
    if (outside)
      notify(
        `${outside.toLocaleString()} blocks were outside the editable area and were skipped.`,
        'error'
      )
  }

  function cancelPlacement() {
    if (!placement()) return false
    setPlacement(null)
    writeHint(null)
    return true
  }

  return {
    selectionOps,
    copySelection,
    cutSelection,
    pasteClipboard,
    moveSelection,
    duplicateSelection,
    transformPlacement,
    nudgePlacement,
    commitPlacement,
    cancelPlacement
  }
}

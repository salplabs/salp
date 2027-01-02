import { Cell as StateCell } from '~/shared/cell'
import type { VoxelClipboard, VoxelClipboardStore } from '~/workbench/editor/voxelClipboardModel'
import type { BuilderTransform } from '~/features/shared/voxelBuilderTransforms'
import type { VoxelStudioSource } from './studioSource'
import { placementBounds, type StudioPlacement } from './studioState'
import type { StudioTool, ToolHost } from '../tools/toolTypes'
import {
  clipboardFromCells,
  fillEdits,
  hollowEdits,
  placementEdits,
  replaceEdits,
  stackEdits,
  transformClipboard,
  wallEdits
} from './selectionOps'
import {
  boxSize,
  boxVolume,
  cellKey,
  type Box,
  type Cell,
  type ReadCell,
  type StudioBlock
} from './studioTypes'

/** Selection commands borrow one edit queue and one activation-scoped clipboard. */
export function createVoxelSelectionCommands(options: {
  source: Pick<VoxelStudioSource, 'readBox' | 'canEdit'>
  host: Pick<
    ToolHost,
    'selection' | 'setSelection' | 'activeBlock' | 'options' | 'commit' | 'notify' | 'setHint'
  >
  clipboard: VoxelClipboardStore
  tool(): StudioTool
  targetCell(): Cell
  lastPointer(): PointerEvent | null
  pointerAnchor(event: PointerEvent, size: Cell): Cell | null
}) {
  const { source, host } = options
  const { commit } = host
  const placement = new StateCell<StudioPlacement | null>(null)
  const { activeBlock, setHint, notify, setSelection, selection } = host
  const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
  async function readSelection(): Promise<{ box: Box; cells: ReadCell[] } | null> {
    const box = selection()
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
      notify(errorMessage(cause), 'error')
    }
  }

  const selectionOps = {
    fill: (block: StudioBlock | null = activeBlock()) =>
      run(async () => {
        const box = selection()
        if (!box) return notify('Select a region first (M).', 'error')
        if (!block) return notify('Choose a block first.', 'error')
        await commit(fillEdits(box, block), 'Fill selection')
      }),
    clear: (box = selection()) =>
      run(async () => {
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
        const box = selection()
        if (!box) return notify('Select a region first (M).', 'error')
        await commit(hollowEdits(box), 'Hollow')
      }),
    walls: () =>
      run(async () => {
        const box = selection()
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
          host.options().paste.includeAir
        )
        await commit(edits, `Stack ×${count}`)
      })
  }

  async function copySelection(cut = false): Promise<boolean> {
    const read = await readSelection()
    if (!read) return false
    options.clipboard.set(clipboardFromCells(read.cells, read.box))
    const size = boxSize(read.box)
    notify(`Copied ${size.x} × ${size.y} × ${size.z}`)
    if (cut) await selectionOps.clear(read.box)
    return true
  }

  function followPointer(event: PointerEvent) {
    const current = placement.now
    if (!current?.follow) return
    const anchor = options.pointerAnchor(event, current.clipboard.size)
    if (!anchor) return
    if (
      anchor.x === current.anchor.x &&
      anchor.y === current.anchor.y &&
      anchor.z === current.anchor.z
    )
      return
    placement.set({ ...current, anchor })
  }

  function placementClick(event: PointerEvent) {
    const current = placement.now
    if (!current) return false
    if (current.follow) void commitPlacement(event.shiftKey)
    else {
      placement.set({ ...current, follow: true })
      followPointer(event)
    }
    return true
  }

  function placementKey(event: KeyboardEvent, key: string) {
    if (!placement.now) return false
    const step = event.shiftKey ? 8 : 1
    const plain = !event.ctrlKey && !event.metaKey
    if (key === 'escape') cancelPlacement()
    else if (key === 'enter') void commitPlacement()
    else if (key === 'r' && plain) transformPlacement('rotate')
    else if (key === 'x' && event.shiftKey && plain) transformPlacement('mirrorX')
    else if (key === 'z' && event.shiftKey && plain) transformPlacement('mirrorZ')
    else if (key === 'arrowleft') nudgePlacement('x', -step)
    else if (key === 'arrowright') nudgePlacement('x', step)
    else if (key === 'arrowup') nudgePlacement('z', -step)
    else if (key === 'arrowdown') nudgePlacement('z', step)
    else if (key === 'pageup') nudgePlacement('y', step)
    else if (key === 'pagedown') nudgePlacement('y', -step)
    else return false
    event.preventDefault()
    event.stopPropagation()
    return true
  }

  function startPlacement(
    input:
      | { label: 'Paste'; clipboard: VoxelClipboard }
      | { label: 'Move' | 'Duplicate'; box: Box; cells: ReadCell[] }
  ) {
    const clipboard =
      input.label === 'Paste' ? input.clipboard : clipboardFromCells(input.cells, input.box)
    options.tool().cancel?.()
    const anchor = {
      ...(input.label === 'Paste' ? (selection()?.min ?? options.targetCell()) : input.box.min)
    }
    if (input.label === 'Move') {
      placement.set({ label: input.label, clipboard, anchor, follow: false, sourceBox: input.box })
      return
    }
    placement.set({ label: input.label, clipboard, anchor, follow: true })
    const pointer = options.lastPointer()
    if (pointer) followPointer(pointer)
  }

  async function pasteClipboard(): Promise<boolean> {
    const clipboard = options.clipboard.get()
    if (!clipboard?.blocks.length) {
      notify('The clipboard is empty. Select a region and copy it first.', 'error')
      return false
    }
    startPlacement({ label: 'Paste', clipboard })
    return true
  }

  async function placeSelection(label: 'Move' | 'Duplicate') {
    const read = await readSelection()
    if (read) startPlacement({ label, ...read })
  }

  function transformPlacement(transform: BuilderTransform) {
    const current = placement.now
    if (!current) return
    placement.set({ ...current, clipboard: transformClipboard(current.clipboard, transform) })
  }

  function nudgePlacement(axis: keyof Cell, delta: number) {
    const current = placement.now
    if (!current) return
    const anchor = { ...current.anchor }
    anchor[axis] += delta
    placement.set({ ...current, follow: false, anchor })
  }

  async function commitPlacement(keep = false) {
    const current = placement.now
    if (!current) return
    const edits = placementEdits(current.clipboard, current.anchor, host.options().paste.includeAir)
    const moving = current.label === 'Move'
    if (moving) {
      const { min, max } = current.sourceBox
      // Reverse twice to prepend the clears without shifting every edit for each cell.
      edits.reverse()
      const written = new Set(edits.map(edit => cellKey(edit)))
      for (let x = min.x; x <= max.x; x++) {
        for (let y = min.y; y <= max.y; y++) {
          for (let z = min.z; z <= max.z; z++) {
            if (!written.has(`${x},${y},${z}`)) edits.push({ x, y, z, block: null, voxelData: {} })
          }
        }
      }
      edits.reverse()
    }
    let outside = 0
    for (const edit of edits) {
      if (source.canEdit(edit)) continue
      if (moving) {
        notify('The whole move must fit inside the editable area.', 'error')
        return
      }
      outside++
    }
    if (!keep) cancelPlacement()
    setSelection(placementBounds(current))
    await commit(edits, current.label, moving ? 'move' : undefined)
    if (outside)
      notify(
        `${outside.toLocaleString()} blocks were outside the editable area and were skipped.`,
        'error'
      )
  }

  function cancelPlacement() {
    if (!placement.now) return false
    placement.set(null)
    setHint(null)
    return true
  }

  return {
    selectionOps,
    copySelection: () => copySelection(),
    cutSelection: () => copySelection(true),
    pasteClipboard,
    moveSelection: () => placeSelection('Move'),
    duplicateSelection: () => placeSelection('Duplicate'),
    transformPlacement,
    placement: () => placement.value,
    placingNow: () => placement.now !== null,
    placementClick,
    followPointer,
    placementKey,
    commitPlacement,
    cancelPlacement
  }
}

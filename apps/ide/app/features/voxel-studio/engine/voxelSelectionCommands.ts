import { createSignal } from '@solidjs/signals'
import type { VoxelClipboard, VoxelClipboardStore } from '~/workbench/editor/voxelClipboardModel'
import type { BuilderTransform } from '~/features/shared/voxelBuilderTransforms'
import type { VoxelStudioSource } from './studioSource'
import { placementBounds, type StudioPlacement } from './studioState'
import { placeTarget, type ToolPointer, type StudioTool, type ToolHost } from '../tools/toolTypes'
import { OperationTooLargeError } from './shapes'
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
  sample(event: PointerEvent): ToolPointer | null
}) {
  const { source, sample, host } = options
  const { commit } = host
  const [placement, setPlacement] = createSignal<StudioPlacement | null>(null)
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
      notify(cause instanceof OperationTooLargeError ? cause.message : errorMessage(cause), 'error')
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

  function followPointer(event: PointerEvent, current = placement()) {
    if (!current?.follow) return
    const pointer = sample(event)
    const target = pointer ? placeTarget(pointer) : null
    if (!target) return
    const size = current.clipboard.size
    const anchor = {
      x: target.x - Math.floor(size.x / 2),
      y: target.y,
      z: target.z - Math.floor(size.z / 2)
    }
    if (
      anchor.x === current.anchor.x &&
      anchor.y === current.anchor.y &&
      anchor.z === current.anchor.z
    )
      return
    setPlacement({ ...current, anchor })
  }

  function placementKey(event: KeyboardEvent, key: string) {
    if (!placement()) return false
    const step = event.shiftKey ? 8 : 1
    const nudges: Record<string, Cell> = {
      arrowleft: { x: -step, y: 0, z: 0 },
      arrowright: { x: step, y: 0, z: 0 },
      arrowup: { x: 0, y: 0, z: -step },
      arrowdown: { x: 0, y: 0, z: step },
      pageup: { x: 0, y: step, z: 0 },
      pagedown: { x: 0, y: -step, z: 0 }
    }
    const plain = !event.ctrlKey && !event.metaKey
    let handled = true
    if (key === 'escape') cancelPlacement()
    else if (key === 'enter') void commitPlacement()
    else if (key === 'r' && plain) transformPlacement('rotate')
    else if (key === 'x' && event.shiftKey && plain) transformPlacement('mirrorX')
    else if (key === 'z' && event.shiftKey && plain) transformPlacement('mirrorZ')
    else if (nudges[key]) nudgePlacement(nudges[key]!)
    else handled = false
    if (handled) {
      event.preventDefault()
      event.stopPropagation()
      return true
    }
    return false
  }

  function startPlacement(
    clipboard: VoxelClipboard,
    label: string,
    settings: { anchor?: Cell; clear?: Box | null; follow?: boolean } = {}
  ) {
    options.tool().cancel?.()
    const anchor = settings.anchor ?? selection()?.min ?? options.targetCell()
    const placed: StudioPlacement = {
      clipboard,
      anchor: { ...anchor },
      follow: settings.follow ?? true,
      label,
      clear: settings.clear ?? null
    }
    setPlacement(placed)
    const pointer = options.lastPointer()
    if (pointer) followPointer(pointer, placed)
  }

  async function pasteClipboard(): Promise<boolean> {
    const clipboard = options.clipboard.get()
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
    const edits = placementEdits(current.clipboard, current.anchor, host.options().paste.includeAir)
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
      setHint(null)
    }
    setSelection(placementBounds(current))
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
    setHint(null)
    return true
  }

  return {
    selectionOps,
    copySelection: () => copySelection(),
    cutSelection: () => copySelection(true),
    pasteClipboard,
    moveSelection,
    duplicateSelection,
    transformPlacement,
    placement,
    setPlacement,
    followPointer,
    placementKey,
    commitPlacement,
    cancelPlacement
  }
}

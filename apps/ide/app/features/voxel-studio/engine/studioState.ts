import { createMemo, type StoreSetter } from '@solidjs/signals'
import { studioToolOf, type StudioToolId } from '../studioToolList'
import type { VoxelClipboard } from '~/workbench/editor/voxelClipboardModel'
import type { CameraSnapshot } from './navigation'
import type { StudioToolOptions } from '../tools/toolTypes'
import { normalizeToolOptions } from '../tools/toolTypes'
import {
  AIR,
  blockKey,
  isAirBlock,
  sameBlock,
  shortBlockName,
  cloneBlock,
  type Box,
  type Cell,
  type Face,
  type StudioBlock
} from './studioTypes'

export const HOTBAR_SIZE = 9
const RECENT_LIMIT = 24

export const STARTER_BLOCKS = [
  'stone',
  'cobblestone',
  'stone_bricks',
  'oak_planks',
  'oak_log',
  'glass',
  'brick_block',
  'white_concrete',
  'grass_block'
].map(name => ({ name: `minecraft:${name}`, states: {}, version: AIR.version }))

type StudioHistoryEntry = { label: string; count: number }

export type StudioPersistedState = {
  tool: StudioToolId
  options: StudioToolOptions
  hotbar: { slots: Array<StudioBlock | null>; active: number }
  recent: StudioBlock[]
  selection: Box | null
  camera: CameraSnapshot | null
  grid: boolean
  history: { entries: StudioHistoryEntry[]; index: number }
}

export type StudioHover = {
  cell: Cell
  face: Face | null
  block: StudioBlock | null
} | null

export type StudioPlacement = {
  clipboard: VoxelClipboard
  anchor: Cell
  follow: boolean
  label: string
  /** Cells cleared when the placement commits (moving a selection). */
  clear: Box | null
}

export function placementBounds({ anchor, clipboard: { size } }: StudioPlacement): Box {
  return {
    min: { ...anchor },
    max: { x: anchor.x + size.x - 1, y: anchor.y + size.y - 1, z: anchor.z + size.z - 1 }
  }
}

function isBlock(value: unknown): value is StudioBlock {
  return !!value && typeof value === 'object' && typeof (value as StudioBlock).name === 'string'
}

function normalizeBox(value: unknown): Box | null {
  const box = value as Box | null
  const valid = (cell: Cell | undefined) =>
    !!cell && [cell.x, cell.y, cell.z].every(Number.isInteger)
  return box && valid(box.min) && valid(box.max)
    ? { min: { ...box.min }, max: { ...box.max } }
    : null
}

/** Normalize the pane's persisted studio state in place. */
export function studioState(viewState: Record<string, unknown>): StudioPersistedState {
  const raw = (
    viewState.studio && typeof viewState.studio === 'object' ? viewState.studio : {}
  ) as Partial<StudioPersistedState>
  const slots = Array.from({ length: HOTBAR_SIZE }, (_, index) => {
    const slot = raw.hotbar?.slots?.[index]
    return isBlock(slot) ? cloneBlock(slot) : null
  })
  const history =
    raw.history && Array.isArray(raw.history.entries)
      ? {
          entries: raw.history.entries
            .filter(entry => entry && typeof entry.label === 'string')
            .slice(-200),
          index: Number(raw.history.index) || 0
        }
      : { entries: [], index: 0 }
  history.index = Math.max(0, Math.min(history.entries.length, history.index))
  const state: StudioPersistedState = {
    tool: studioToolOf(viewState),
    options: normalizeToolOptions(raw.options),
    hotbar: {
      slots: slots.some(Boolean) ? slots : STARTER_BLOCKS.map(cloneBlock),
      active: Math.max(0, Math.min(HOTBAR_SIZE - 1, Number(raw.hotbar?.active) || 0))
    },
    recent: Array.isArray(raw.recent) ? raw.recent.filter(isBlock).slice(0, RECENT_LIMIT) : [],
    selection: normalizeBox(raw.selection),
    camera: raw.camera ?? null,
    grid: raw.grid !== false,
    history
  }
  viewState.studio = state
  return viewState.studio as StudioPersistedState
}

export function createStudioHotbar(options: {
  persisted: Pick<StudioPersistedState, 'hotbar' | 'recent' | 'tool'>
  updatePersisted: StoreSetter<Omit<StudioPersistedState, 'selection'>>
  setTool(id: StudioToolId): void
  notify(message: string): void
  redraw(): void
}) {
  const { persisted, updatePersisted, setTool, notify, redraw } = options
  const activeBlock = createMemo<StudioBlock | null>(
    () => persisted.hotbar.slots[persisted.hotbar.active] ?? null
  )
  function rememberRecent(block: StudioBlock | null) {
    if (!block || isAirBlock(block)) return
    const key = blockKey(block)
    updatePersisted(draft => {
      draft.recent = [
        cloneBlock(block),
        ...persisted.recent.filter(entry => blockKey(entry) !== key)
      ].slice(0, RECENT_LIMIT)
    })
  }

  function selectSlot(index: number) {
    updatePersisted(draft => {
      draft.hotbar.active = Math.max(0, Math.min(HOTBAR_SIZE - 1, index))
    })
  }

  function assignSlot(index: number, block: StudioBlock) {
    updatePersisted(draft => {
      draft.hotbar.slots[index] = cloneBlock(block)
    })
    rememberRecent(block)
    redraw()
  }

  /** Put a block in the active slot, or select the slot that already holds it. */
  function chooseBlock(block: StudioBlock) {
    const existing = persisted.hotbar.slots.findIndex(slot => slot && sameBlock(slot, block))
    if (existing >= 0) {
      selectSlot(existing)
      rememberRecent(block)
    } else assignSlot(persisted.hotbar.active, block)
    if (persisted.tool === 'select' || persisted.tool === 'pick') setTool('pencil')
  }

  function pickBlock(block: StudioBlock) {
    assignSlot(persisted.hotbar.active, block)
    notify(`Picked ${shortBlockName(block.name)}`)
    if (persisted.tool === 'pick') setTool('pencil')
  }

  return { activeBlock, rememberRecent, selectSlot, chooseBlock, pickBlock }
}

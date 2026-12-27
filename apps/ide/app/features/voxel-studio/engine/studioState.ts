import type { VoxelClipboard } from '~/shared/voxelClipboardModel'
import type { CameraSnapshot } from './navigation'
import type { StudioToolOptions } from '../tools/toolTypes'
import { normalizeToolOptions } from '../tools/toolTypes'
import {
  AIR,
  cloneBlock,
  type Box,
  type Cell,
  type Face,
  type StudioBlock,
  type StudioToolId
} from './studioTypes'

export const HOTBAR_SIZE = 9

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

export type StudioHistoryEntry = { label: string; count: number }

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

export type StudioNotice = { id: number; message: string; tone: 'info' | 'error' }

function isStudioTool(value: unknown): value is StudioToolId {
  return (
    typeof value === 'string' &&
    ['select', 'pencil', 'brush', 'line', 'shape', 'fill', 'extrude', 'pick'].includes(value)
  )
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
    tool: isStudioTool(raw.tool) ? raw.tool : 'pencil',
    options: normalizeToolOptions(raw.options),
    hotbar: {
      slots: slots.some(Boolean) ? slots : STARTER_BLOCKS.map(cloneBlock),
      active: Math.max(0, Math.min(HOTBAR_SIZE - 1, Number(raw.hotbar?.active) || 0))
    },
    recent: Array.isArray(raw.recent) ? raw.recent.filter(isBlock).slice(0, 24) : [],
    selection: normalizeBox(raw.selection),
    camera: raw.camera ?? null,
    grid: raw.grid !== false,
    history
  }
  viewState.studio = state
  return viewState.studio as StudioPersistedState
}

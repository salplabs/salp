import type { Box, Cell, Face, StudioBlock, StudioEdit, StudioToolId } from '../engine/studioTypes'
import type { BrushShape, ShapeKind } from '../engine/shapes'
import type { Ray, VoxelHit } from '../engine/voxelRaycast'

export type PencilMode = 'place' | 'paint' | 'erase'
type BrushMode = 'place' | 'paint' | 'erase'

/** `auto` points directional blocks away from the surface they are placed on. */
type PencilFacing = 'auto' | Face

export type StudioToolOptions = {
  pencil: { mode: PencilMode; facing: PencilFacing }
  brush: { shape: BrushShape; radius: number; mode: BrushMode }
  line: { thickness: number }
  shape: { kind: ShapeKind; hollow: boolean; thickness: number }
  fill: { connected: '3d' | '2d'; replaceAir: boolean }
  paste: { includeAir: boolean }
}

const DEFAULT_TOOL_OPTIONS: StudioToolOptions = {
  pencil: { mode: 'place', facing: 'auto' },
  brush: { shape: 'sphere', radius: 2, mode: 'place' },
  line: { thickness: 1 },
  shape: { kind: 'box', hollow: false, thickness: 1 },
  fill: { connected: '3d', replaceAir: false },
  paste: { includeAir: false }
}

export function normalizeToolOptions(raw: unknown): StudioToolOptions {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<StudioToolOptions>
  const pick = <T extends object>(base: T, patch: unknown): T => ({
    ...base,
    ...(patch && typeof patch === 'object' ? patch : {})
  })
  return {
    pencil: pick(DEFAULT_TOOL_OPTIONS.pencil, value.pencil),
    brush: pick(DEFAULT_TOOL_OPTIONS.brush, value.brush),
    line: pick(DEFAULT_TOOL_OPTIONS.line, value.line),
    shape: pick(DEFAULT_TOOL_OPTIONS.shape, value.shape),
    fill: pick(DEFAULT_TOOL_OPTIONS.fill, value.fill),
    paste: pick(DEFAULT_TOOL_OPTIONS.paste, value.paste)
  }
}

/** Pointer sample resolved against the scene once per event. */
export type ToolPointer = {
  clientX: number
  clientY: number
  shift: boolean
  primary: boolean
  /** Click count from the pointer event (2 = double click). */
  clicks: number
  ray: Ray
  /** First solid block under the pointer. */
  hit: VoxelHit | null
  /** Cell on the working plane under the pointer, when nothing is hit. */
  plane: Cell | null
  /** Normal axis of the working plane (Y in 3D and Top, Z in Front, X in Side). */
  planeAxis: 'x' | 'y' | 'z'
}

/** Pending edit shown as a ghost until it is committed. */
export type ToolPreview = {
  cells: readonly Cell[]
  /** Block to place, or null for erase previews. */
  block: StudioBlock | null
  bounds?: Box | null
}

type ToolCursor = { box: Box; face: Face | null; color: number } | null

/** Services a tool may use. Provided by the studio controller. */
export type ToolHost = {
  options: () => StudioToolOptions
  activeBlock: () => StudioBlock | null
  blockAt: (cell: Cell) => StudioBlock | null
  canEdit: (cell: Cell) => boolean
  /** Apply edits as one undoable operation. */
  commit: (edits: StudioEdit[], label: string) => Promise<number>
  setPreview: (preview: ToolPreview | null) => void
  selection: () => Box | null
  setSelection: (box: Box | null) => void
  /** Selection resize/move handle under the pointer. */
  handleAt: (clientX: number, clientY: number) => { face: Face; point: Cell } | null
  setActiveHandle: (face: Face | null) => void
  setHint: (hint: string | null) => void
  notify: (message: string, tone?: 'info' | 'error') => void
  pickBlock: (block: StudioBlock) => void
  /** Plane intersection for an arbitrary axis-aligned plane. */
  rayAxis: (ray: Ray, anchor: Cell, axis: 'x' | 'y' | 'z') => number | null
}

export interface StudioTool {
  readonly id: StudioToolId
  pointerDown?(pointer: ToolPointer): void
  pointerMove?(pointer: ToolPointer, dragging: boolean): void
  pointerUp?(pointer: ToolPointer): void
  /** Right click without dragging (dragging looks around). */
  secondaryClick?(pointer: ToolPointer): void
  keyDown?(event: KeyboardEvent): boolean
  cursor?(pointer: ToolPointer | null): ToolCursor
  /** Escape. Returns true when the tool had something to cancel. */
  cancel?(): boolean
  /** Enter. */
  confirm?(): boolean
  deactivate?(): void
}

export const PLACE_COLOR = 0xffffff
export const ERASE_COLOR = 0xf87171
export const SELECT_COLOR = 0xfbbf24

/** Cell where a new block goes for this pointer. */
export function placeTarget(pointer: ToolPointer): Cell | null {
  return pointer.hit?.adjacent ?? pointer.plane
}

/** Existing block under the pointer, or the plane cell in empty space. */
export function surfaceTarget(pointer: ToolPointer): Cell | null {
  return pointer.hit?.cell ?? pointer.plane
}

export function unitBox(cell: Cell): Box {
  return { min: { ...cell }, max: { ...cell } }
}

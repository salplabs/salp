import type { Accessor } from '@solidjs/signals'
import type { RegionUpload } from './voxelRenderer'
import type { Box, Cell, ReadCell, StudioBlock, StudioEdit } from './studioTypes'

export type StudioHistoryEntry = { readonly label: string; readonly count?: number }
export type StudioHistory = { index: number; entries: StudioHistoryEntry[] }

/** Part of a single edit has already been staged and is available for undo. */
export class PartialVoxelEditError extends Error {
  constructor(
    readonly changed: number,
    cause: unknown
  ) {
    super(
      `${changed.toLocaleString()} blocks changed before the edit stopped. ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    )
  }
}

/** Receives region meshes from a source as they load or change. */
export type RegionSink = {
  set: (upload: RegionUpload) => void
  /** With `fade`, the region's terrain fades out instead of vanishing. */
  remove: (key: string, options?: { fade?: boolean }) => void
  clear: () => void
}

/**
 * Everything the studio needs from a document. The world and structure
 * adapters implement this; tools, rendering and UI are shared.
 */
export type VoxelStudioSource = {
  readonly kind: 'structure' | 'world'
  /** Edits are allowed right now. */
  readonly editable: Accessor<boolean>
  /** Short loading message, or null when ready. */
  readonly loading: Accessor<string | null>
  /** Problem with the document itself (load failures). */
  readonly error: Accessor<string | null>
  /** What is damaged in the document. It can only be looked at then. */
  readonly damage?: Accessor<string | null>
  /** Bumped whenever blocks change, for UI that reads blocks. */
  readonly revision: Accessor<number>
  /** Bumped when retained undo/redo history is discarded. */
  readonly historyGeneration?: { readonly now: number; readonly value: number }
  /** Inclusive space that may be edited. Worlds use very large X/Z limits. */
  limits: () => Box
  /** Bounds of existing content for framing, or null when empty. */
  contentBounds: () => Box | null
  /** Default working plane height for building in empty space. */
  planeY: () => number
  blockAt: (cell: Cell) => StudioBlock | null
  /** Fast occupancy test for raycasting. */
  isSolid: (x: number, y: number, z: number) => boolean
  canEdit: (cell: Cell) => boolean
  /**
   * Read every block in a box, including blocks hidden inside terrain.
   * Missing entries are air.
   */
  readBox: (box: Box) => Promise<ReadCell[]>
  /** Apply edits as one undoable step. Returns the number of changed blocks. */
  apply: (edits: StudioEdit[], operation?: 'move' | 'place', label?: string) => Promise<number>
  history: () => StudioHistory
  undo: () => Promise<boolean>
  redo: () => Promise<boolean>
  canUndo: () => boolean
  canRedo: () => boolean
  /** Stream region meshes into the renderer. Returns a detach function. */
  attach: (sink: RegionSink) => () => void
  /** Camera moved; worlds stream nearby regions. */
  update?: (camera: Cell) => void
  /** Blocks used in the document, most common first. */
  usedBlocks: () => StudioBlock[]
  dispose?: () => void
}

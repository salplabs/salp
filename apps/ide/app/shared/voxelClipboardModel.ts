import type {
  McStructureBlock,
  VoxelCellData,
  VoxelDataTransform
} from '@salplabs/ide-runtime/protocol'
import { createContext, createMemo, createSignal } from '@solidjs/signals'

/** Relative voxel clipboard shared by structure and world editors. */
type VoxelClipboardBlock = {
  dx: number
  dy: number
  dz: number
  block: McStructureBlock
  voxelData?: VoxelCellData
}

export type VoxelClipboard = {
  blocks: VoxelClipboardBlock[]
  size: { x: number; y: number; z: number }
}

export type VoxelClipboardStore = {
  get: () => VoxelClipboard | null
  set: (next: VoxelClipboard | null) => void
  clear: () => void
}

export function createVoxelClipboardStore(
  initial: VoxelClipboard | null = null
): VoxelClipboardStore {
  let clipboard = initial
  return {
    get: () => clipboard,
    set: next => {
      clipboard = next
    },
    clear: () => {
      clipboard = null
    }
  }
}

/** Compose a placement around opaque NBT; decoding stays in the Rust domain. */
export function transformVoxelData(
  data: VoxelCellData | undefined,
  next: VoxelDataTransform
): VoxelCellData | undefined {
  if (!data) return undefined
  const current = data.transform ?? { xx: 1, xz: 0, zx: 0, zz: 1, x: 0, y: 0, z: 0 }
  return {
    ...(data.secondaryBlock ? { secondaryBlock: data.secondaryBlock } : {}),
    ...(data.positionData ? { positionData: [...data.positionData] } : {}),
    ...(data.entities ? { entities: data.entities.map(bytes => [...bytes]) } : {}),
    transform: {
      xx: next.xx * current.xx + next.xz * current.zx,
      xz: next.xx * current.xz + next.xz * current.zz,
      zx: next.zx * current.xx + next.zz * current.zx,
      zz: next.zx * current.xz + next.zz * current.zz,
      x: next.xx * current.x + next.xz * current.z + next.x,
      y: current.y + next.y,
      z: next.zx * current.x + next.zz * current.z + next.z
    }
  }
}

/** Track the last clipboard this pane read or wrote. */
export function createVoxelClipboardBinding(store: VoxelClipboardStore) {
  const [current, setCurrent] = createSignal(store.get())
  function readVoxelClipboard(): VoxelClipboard | null {
    const value = store.get()
    setCurrent(value)
    return value
  }
  function writeVoxelClipboard(next: VoxelClipboard | null) {
    store.set(next)
    setCurrent(next)
  }
  const hasClipboard = createMemo(() => (current()?.blocks.length ?? 0) > 0)
  return {
    readVoxelClipboard,
    writeVoxelClipboard,
    hasClipboard
  }
}

export type VoxelClipboardBinding = ReturnType<typeof createVoxelClipboardBinding>

export const VoxelClipboardKey = createContext<VoxelClipboardStore>(undefined, 'VoxelClipboard')

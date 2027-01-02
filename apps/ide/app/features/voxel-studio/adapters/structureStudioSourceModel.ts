import { createLifetime } from '~/shared/owner'
import { createEffect } from '@solidjs/signals'
import { createSignal, createMemo, getOwner, untrack } from '@solidjs/signals'
import type { Accessor } from '@solidjs/signals'
import type {
  McStructureEdit,
  McStructurePreview,
  StructureRegionPreview
} from '@salplabs/ide-runtime/protocol'
import type { StructureResource } from '~/features/structure/structureResource'
import type { RegionSink, VoxelStudioSource } from '../engine/studioSource'
import {
  AIR,
  blockKey,
  boxContains,
  cloneBlock,
  isAirBlock,
  type Box,
  type Cell,
  type ReadCell,
  type StudioEdit,
  type StudioBlock
} from '../engine/studioTypes'

export type StructureLayer = 'primary' | 'secondary'

const REGION_AXIS = 32

/** Studio source over a retained `.mcstructure` session (or a jigsaw assembly). */
export function createStructureStudioSource(options: {
  resource: () => StructureResource | undefined
  editable: () => boolean
  layer: Accessor<StructureLayer>
}): VoxelStudioSource & { preview: Accessor<McStructurePreview | null> } {
  const owner = getOwner()
  const preview = createMemo<McStructurePreview | null>(
    () => options.resource()?.value.value?.preview ?? null
  )
  const [revision, setRevision] = createSignal(0)
  const error = createMemo(() => options.resource()?.error.value ?? null)
  const pendingGeometry = createMemo(() => {
    const resource = options.resource()
    if (!resource) return 'Opening structure…'
    // Nothing was assembled, so no blocks will follow; the jigsaw editor says why.
    if (resource.value.value?.jigsaw?.error) return null
    const current = preview()
    if (!current) return 'Loading structure…'
    if (!current.regions) return 'Preparing structure…'
    const total =
      Math.ceil(current.size.x / REGION_AXIS) *
      Math.ceil(current.size.y / REGION_AXIS) *
      Math.ceil(current.size.z / REGION_AXIS)
    if (current.regions.length < total)
      return `Loading structure blocks… ${Math.floor((current.regions.length / total) * 100)}%`
    return null
  })
  // A failed replacement leaves the complete scene and its editing session intact.
  const loading = createMemo(() => (error() ? null : pendingGeometry()))
  const editable = createMemo(
    () => options.editable() && !!preview()?.regions && !pendingGeometry()
  )

  // A reassembled jigsaw is a new scene that can restart at generation 0, so
  // a size change counts as a new revision too.
  createEffect(
    () => {
      const current = preview()
      return current
        ? `${current.sceneGeneration}:${current.size.x}x${current.size.y}x${current.size.z}`
        : ''
    },
    () => {
      setRevision(previous => previous + 1)
    },
    { defer: true }
  )

  function indices(layer: StructureLayer): ArrayLike<number> | undefined {
    const current = preview()
    if (!current) return undefined
    return layer === 'secondary'
      ? current.secondaryBlockIndices
      : (current.primaryBlockIndices ?? current.blockIndices)
  }

  function index(cell: Cell): number {
    const size = preview()?.size
    if (
      !size ||
      cell.x < 0 ||
      cell.y < 0 ||
      cell.z < 0 ||
      cell.x >= size.x ||
      cell.y >= size.y ||
      cell.z >= size.z
    )
      return -1
    return (cell.x * size.y + cell.y) * size.z + cell.z
  }

  /** Effective block: primary, falling back to the co-located secondary layer when void. */
  function paletteIndexAt(cell: Cell, layer = options.layer()): number {
    const position = index(cell)
    if (position < 0) return -1
    if (layer === 'secondary') return indices('secondary')?.[position] ?? -1
    const primary = indices('primary')?.[position] ?? -1
    // Matches the Rust mesher: the primary layer wins whenever it is set.
    if (primary >= 0) return primary
    return indices('secondary')?.[position] ?? -1
  }

  function blockAt(cell: Cell): StudioBlock | null {
    const paletteIndex = paletteIndexAt(cell)
    const block = paletteIndex >= 0 ? preview()?.palette[paletteIndex] : undefined
    return block && !isAirBlock(block) ? block : null
  }

  const airMask = createMemo(() => preview()?.palette.map(block => isAirBlock(block)) ?? [])

  function isSolid(x: number, y: number, z: number): boolean {
    const paletteIndex = paletteIndexAt({ x, y, z })
    return paletteIndex >= 0 && airMask()[paletteIndex] === false
  }

  function limits(): Box {
    const size = preview()?.size ?? { x: 1, y: 1, z: 1 }
    return { min: { x: 0, y: 0, z: 0 }, max: { x: size.x - 1, y: size.y - 1, z: size.z - 1 } }
  }

  function canEdit(cell: Cell): boolean {
    return !!preview() && boxContains(limits(), cell)
  }

  function contentBounds(): Box | null {
    return preview() ? limits() : null
  }

  async function readBox(box: Box) {
    const resource = options.resource()
    const read = resource?.readBlocks
      ? await resource.readBlocks(
          [box.min.x, box.min.y, box.min.z],
          [box.max.x, box.max.y, box.max.z],
          options.layer()
        )
      : null
    const cells: ReadCell[] = []
    let offset = 0
    for (let x = box.min.x; x <= box.max.x; x++) {
      for (let y = box.min.y; y <= box.max.y; y++) {
        for (let z = box.min.z; z <= box.max.z; z++) {
          const cell = { x, y, z }
          const block = read?.palette[read.indices[offset] ?? -1] as StudioBlock | undefined
          const voxelData = read?.voxelData?.[offset]
          offset++
          cells.push({
            ...cell,
            block: block ?? blockAt(cell) ?? AIR,
            ...(voxelData ? { voxelData } : {})
          })
        }
      }
    }
    return cells
  }

  async function apply(
    edits: StudioEdit[],
    _operation?: 'move' | 'place',
    label?: string
  ): Promise<number> {
    const resource = options.resource()
    const current = preview()
    if (!resource || !current) return 0
    const layer = options.layer()
    const known = new Map<string, number>()
    current.palette.forEach((block, paletteIndex) => {
      const key = blockKey(block)
      if (!known.has(key)) known.set(key, paletteIndex)
    })
    // Edits share a few block objects, so each is keyed and cloned once.
    const targets = new Map<StudioBlock, Pick<McStructureEdit, 'paletteIndex' | 'block'>>()
    const targetOf = (block: StudioBlock) => {
      let target = targets.get(block)
      if (!target) {
        const existing = known.get(blockKey(block))
        target =
          existing !== undefined
            ? { paletteIndex: existing }
            : { paletteIndex: -1, block: cloneBlock(block) }
        targets.set(block, target)
      }
      return target
    }
    const structureEdits: McStructureEdit[] = edits.map(edit => {
      // Primary-layer erases write air so the structure clears that cell
      // when it is placed; the secondary layer is cleared to void.
      const block = edit.block ?? (layer === 'primary' ? AIR : null)
      const base = {
        x: edit.x,
        y: edit.y,
        z: edit.z,
        layer,
        ...(edit.voxelData ? { voxelData: edit.voxelData } : {})
      }
      return block ? { ...base, ...targetOf(block) } : { ...base, paletteIndex: -1 }
    })
    const applied = await resource.applyEdits(structureEdits, label)
    return applied ? edits.length : 0
  }

  function regionUpload(region: StructureRegionPreview, palette: McStructurePreview['palette']) {
    return {
      key: `${region.key.x},${region.key.y},${region.key.z}`,
      origin: {
        x: region.key.x * REGION_AXIS,
        y: region.key.y * REGION_AXIS,
        z: region.key.z * REGION_AXIS
      },
      mesh: options.layer() === 'secondary' ? region.secondaryMesh : region.mesh,
      palette
    }
  }

  function attach(sink: RegionSink) {
    const uploaded = new Map<string, StructureRegionPreview>()
    let uploadedLayer = options.layer()
    const sync = () => {
      const current = preview()
      if (!current?.regions) {
        if (uploaded.size) sink.clear()
        uploaded.clear()
        return
      }
      const layerChanged = uploadedLayer !== options.layer()
      uploadedLayer = options.layer()
      const seen = new Set<string>()
      for (const region of current.regions) {
        const upload = regionUpload(region, current.palette)
        seen.add(upload.key)
        if (!layerChanged && uploaded.get(upload.key) === region) continue
        uploaded.set(upload.key, region)
        sink.set(upload)
      }
      for (const key of [...uploaded.keys()]) {
        if (seen.has(key)) continue
        uploaded.delete(key)
        sink.remove(key)
      }
    }
    const lifetime = createLifetime(owner)
    lifetime.run(() =>
      createEffect(
        () => [preview()?.regions, options.layer()] as const,
        () => untrack(sync)
      )
    )
    return () => {
      lifetime.dispose()
      sink.clear()
    }
  }

  function usedBlocks(): StudioBlock[] {
    const current = preview()
    if (!current) return []
    const counts = new Uint32Array(current.palette.length)
    for (const layer of ['primary', 'secondary'] as const) {
      const values = indices(layer)
      if (!values) continue
      for (let position = 0; position < values.length; position++) {
        const paletteIndex = values[position]!
        if (paletteIndex >= 0 && paletteIndex < counts.length) counts[paletteIndex]!++
      }
    }
    const seen = new Set<string>()
    return [...counts.keys()]
      .filter(paletteIndex => counts[paletteIndex])
      .sort((a, b) => counts[b]! - counts[a]! || a - b)
      .map(paletteIndex => current.palette[paletteIndex]!)
      .filter(block => {
        if (isAirBlock(block)) return false
        const key = blockKey(block)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
  }

  return {
    kind: 'structure',
    preview,
    editable,
    loading,
    error,
    revision,
    limits,
    contentBounds,
    planeY: () => 0,
    blockAt,
    isSolid,
    canEdit,
    readBox,
    apply,
    history: () => options.resource()?.studioHistory?.() ?? { index: 0, entries: [] },
    undo: async () => (await options.resource()?.undo()) ?? false,
    redo: async () => (await options.resource()?.redo()) ?? false,
    canUndo: () => Boolean(options.resource()?.history.canUndo),
    canRedo: () => Boolean(options.resource()?.history.canRedo),
    attach,
    usedBlocks
  }
}

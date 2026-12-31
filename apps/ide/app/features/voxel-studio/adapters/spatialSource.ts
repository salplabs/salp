import type { WorldDimension } from '@salpland/ide-runtime/protocol'
import type { StructureResource } from '~/features/structure/structureResource'
import type { WorldPreviewResource } from '~/features/world/worldResource'
import type { VoxelStudioSource } from '../engine/studioSource'
import type { StructureLayer } from './structureStudioSourceModel'

export type SpatialResource = StructureResource | WorldPreviewResource

type SpatialSource = VoxelStudioSource & {
  /** What a world has loaded. */
  stats?(): { regions: number; coarse: number; loading: number }
  /** Read everything again. */
  reset?(): Promise<void>
}

/** Creates the blocks a studio shows. Worlds and structures each take what they need. */
export type CreateSpatialSource<Resource extends SpatialResource = SpatialResource> = (options: {
  resource(): Resource | undefined
  dimension(): WorldDimension
  layer(): StructureLayer
  renderDistance(): number
  farDistance(): number
  readonly(): boolean
  /** Whether the tab edits a structure; a world only asks for `readonly`. */
  editable(): boolean
}) => SpatialSource

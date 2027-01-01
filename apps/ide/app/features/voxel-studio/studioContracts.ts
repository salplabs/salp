import type { PreviewAssetStore } from '~/workbench/preview/assetStore'
import type { WorldBlocks } from '@salplabs/ide-runtime/browser'
import type { BlockTextureContext } from './engine/blockTextures'
import type { StudioToolId } from './studioToolList'
import type { CameraView } from './engine/studioTypes'
import type { StructureLayer } from './adapters/structureStudioSourceModel'

export type VoxelPreviewContext = BlockTextureContext & {
  revision?: () => number
  indexReady?: () => boolean
  indexError?: () => string | null
  assetStore?: PreviewAssetStore
  projectNamespace?: () => string | null
  requestWorldBlocks?: () => Promise<WorldBlocks>
}

type VoxelStudioCapabilities = {
  tool?: () => StudioToolId
  setTool?: (tool: StudioToolId) => void
  view?: () => CameraView
  setView?: (view: CameraView) => void
  editable?: () => boolean
  grid?: () => boolean
  toggleGrid?: () => void
  frame?: () => void
  frameSelection?: () => void
  openBlocks?: () => void
  /** Structures only. */
  layer?: () => StructureLayer
  selectLayer?: (layer: StructureLayer) => void
  focusViewport?: () => void
}

declare module '~/workbench/editor/editorRegistry' {
  interface ContributedEditorCapabilities {
    voxel?: VoxelStudioCapabilities
  }
}

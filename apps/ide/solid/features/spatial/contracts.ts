import type { EditorPanelCachePort } from '../../../app/workbench/panels/editorPanelLayoutCache'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '../../../app/workbench/panels/createEditorPanelLayout'
import type { StructurePreviewContext } from '../../../app/features/structure/structureResource'
import type {
  CreateSpatialSource,
  SpatialResource
} from '../../../app/features/voxel-studio/adapters/spatialSource'
import type { LinkedFiles } from '../../../app/workbench/editor/linkedFiles'
import type { WorldPreviewContext } from '../../../app/features/world/worldPreviewContext'
import type { VoxelClipboardStore } from '../../../app/shared/voxelClipboardModel'

export type SpatialProps = {
  kind: 'world' | 'structure'
  path: string
  projectPath?: string
  mode?: 'preview' | 'edit'
  readonly?: boolean
  viewState: Record<string, unknown>
  context: StructurePreviewContext | WorldPreviewContext | null
  resource?: SpatialResource
  /** The files a jigsaw editor changes, saved and reverted with its tab. */
  files?: LinkedFiles | null
  worldRenderDistance: number
  /** Chunks of coarse terrain beyond the render distance. */
  worldFarDistance?: number
}
export type SpatialPaneModel = {
  /** Passed in, so opening a structure does not load what reads and edits a world. */
  createSource: CreateSpatialSource
  getSnapshot(): SpatialProps
  subscribe(listener: () => void): () => void
  commands: {
    panelCache?: EditorPanelCachePort
    clipboard: VoxelClipboardStore | null
    isCurrent(): boolean
    persist(patch: Record<string, unknown>): void
    openPath(path: string): void
    openSource(path: string): void
    connect(handle: EditorPaneHandle, layout: EditorPanelLayoutModel): () => void
  }
}

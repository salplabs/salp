import type { VoxelPreviewContext } from '~/features/voxel-studio/studioContracts'
import type { EditorPanelMemory } from '~/workbench/editorPanels/editorPanelLayoutCache'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '~/workbench/editorPanels/createEditorPanelLayout'
import type {
  CreateSpatialSource,
  SpatialResource
} from '~/features/voxel-studio/adapters/spatialSource'
import type { LinkedFiles } from '~/workbench/editor/linkedFiles'
import type { VoxelClipboardStore } from '~/workbench/editor/voxelClipboardModel'

export type SpatialProps = {
  kind: 'world' | 'structure'
  path: string
  mode?: 'preview' | 'edit'
  readonly?: boolean
  viewState: Record<string, unknown>
  context: VoxelPreviewContext | null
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
  props(): SpatialProps
  commands: {
    panelMemory?: EditorPanelMemory
    clipboard: VoxelClipboardStore
    isCurrent(): boolean
    persist(patch: Record<string, unknown>): void
    openPath(path: string): void
    openSource(path: string): void
    connect(handle: EditorPaneHandle, layout: EditorPanelLayoutModel): () => void
  }
}

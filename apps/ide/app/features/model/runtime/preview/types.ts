import type { ModelEditorViewport, ModelViewerTransform } from '@salplabs/model-viewer/editor'
import { type GeometryEntry } from '@salplabs/editor-model'
import {
  type ModelPreviewOverlay,
  type ModelViewerCameraState,
  type ModelViewerHit,
  type ModelViewerSelection,
  type ModelViewerViewport
} from '@salplabs/model-viewer/editor'
import { type LinkedFiles } from '~/workbench/editor/linkedFiles'
import { type PreviewResource } from '~/workbench/resources/editorResources'
import { type ModelPreviewContext } from '~/workbench/preview/previewContext'
import { type AttachablePreviewContext, type ModelPreviewSelection } from '../../types'
import { type ModelRuntime, type PreviewSession } from '../runtime'
import { type ModelViewportSettings } from '../modelViewSettings'

export type ModelPreviewPanelInput = {
  path: string
  seedIdentifier?: string | null
  context: ModelPreviewContext | null
  /** The project files the studio edits beside the open one; without them it only shows. */
  files?: LinkedFiles | null
  previewResource: PreviewResource<ViewerHandle>
  attachableContext?: AttachablePreviewContext | null
  /** Optional live geometry supplied by the Model Studio. */
  geometryOverride?: GeometryEntry | null
  /** The `format_version` of the document `geometryOverride` comes from. */
  geometryFormat?: string | null
  textureOverride?: string | null
  /** Select combines camera orbiting with geometry picking. */
  editTool?: 'select' | 'move' | 'rotate' | 'scale' | 'pivot' | null
  editSelection?: ModelViewerSelection | null
  /** Additional multi-selected elements, outlined but not attached to the gizmo. */
  editExtraSelections?: readonly ModelViewerSelection[]
  editSnap?: boolean
  /** Projection, display toggles, gizmo space and snap increments of the editor. */
  viewportSettings?: ModelViewportSettings | null
  /** Session-only outliner visibility (bone names that should stay hidden). */
  hiddenBones?: string[]
  /** Read-only coordinate annotations rendered over the model. */
  coordinateOverlays?: readonly ModelPreviewOverlay[]
  /** Keep the viewport usable when no client geometry can be resolved. */
  allowEmptyModel?: boolean
}
export type ModelPreviewPanelProps = Readonly<ModelPreviewPanelInput>
export type ModelPreviewPanelCallbacks = {
  onSelectionChange?(selection: ModelPreviewSelection | null): void
  onViewportSelect?(selection: ModelViewerHit | null, options: { additive: boolean }): void
  onViewportHover?(hit: ModelViewerHit | null): void
  onCameraChange?(state: ModelViewerCameraState): void
  onViewportTransform?(payload: ModelViewerTransform): void
  /** Each step of a gizmo drag, its total so far, to show it live. */
  onViewportTransformLive?(payload: ModelViewerTransform): void
  onTextureLoaded?(asset: { path: string; url: string }): void
  /** Fired after geometry meshes are ready (initial mount or setModel). */
  onModelReady?(): void
}
export type SavedCamera = {
  path: string
  seed: string | null
  /** Framed while the model was still unknown, and only overlays were drawn. */
  overlayOnly: boolean
  viewport: ModelViewerViewport
}

export type ViewerHandle = ModelEditorViewport

type ViewerSession = PreviewSession<ViewerHandle>
/** What every part of the preview may use: its input, its callbacks, and the viewer of the tab. */
export type PreviewHost = {
  props: ModelPreviewPanelProps
  callbacks: ModelPreviewPanelCallbacks
  runtime: Omit<ModelRuntime, 'panels' | 'ownsKey'>
  viewerSession: ViewerSession
}

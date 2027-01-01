import type { EditorPanelMemory } from '../../../app/workbench/panels/editorPanelLayoutCache'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { EditorPanelLayoutModel } from '../../../app/workbench/panels/createEditorPanelLayout'
import type {
  TextureResource,
  TextureSetResource,
  TextureSetAnimationState
} from '../../../app/features/texture/textureEditorResource'
import type {
  ImageEditPanelCallbacks,
  ImageEditPanelProps
} from '../../../app/features/texture/texturePane'

/** The texture set behind a texture, as the material preview and fields read it. */
export type TextureMaterialSnapshot = {
  sourcePath: string
  document: TextureSetResource['textureSetDocument']['value']
  sourceError: string | null
  activeLayer: string | null
  layers: readonly string[]
  images: Readonly<Record<string, ReturnType<TextureSetResource['materialForLayer']>>>
  animation: TextureSetAnimationState | null
  revision: number
  sourceRevision: number
  /** The texture-set JSON document and its authored source, for schema-backed editing. */
  documentPath: string | null
  documentSource: string
}

/** Canonical IO and resources; all texture interaction state is owned by the studio. */
export type TexturePaneModel = {
  props(): ImageEditPanelProps
  callbacks(): ImageEditPanelCallbacks | undefined
  commands: {
    panelMemory?: EditorPanelMemory
    resource(): TextureResource | TextureSetResource | undefined
    viewState(): Readonly<Record<string, unknown>> | null | undefined
    updateViewState(edit: (draft: Record<string, unknown>) => void): void
    connect(handle: EditorPaneHandle, panels: EditorPanelLayoutModel): () => void
  }
}

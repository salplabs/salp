import type { GeometryDocument } from '@salplabs/editor-model'
import type { ModelResourceState, ModelSelectionSnapshot } from '../../modelEditorResource'
import { geometryDraft } from '../geometryDraft'
import type { ModelEditSessionOptions } from './types'

/** The geometry being edited, and how a state of the resource replaces it. */
export function createEditedGeometry(options: ModelEditSessionOptions) {
  let draft: ReturnType<typeof geometryDraft> | null = null

  function install(geometry: GeometryDocument | null) {
    draft = geometry ? geometryDraft(geometry) : null
    options.setDocument(draft?.view ?? null)
  }

  function select(selection: ModelSelectionSnapshot) {
    const geometries = draft?.view.geometries
    const count = geometries?.length ?? 0
    const index = options.restoreSelection(selection, count)
    options.syncPreviewGeometry(geometries?.[index] ?? null)
  }

  /** Shows a state of the resource: its geometry, animation, locks and selection. */
  function restore(state: ModelResourceState) {
    install(state.geometry)
    options.setActiveGeometryPath(state.geometryPath)
    options.setLockedElements({ ...state.locks })
    const animation = state.animation
    options.setAnimationDocument(animation)
    options.setActiveAnimationPath(state.animationPath)
    const animationIds = animation ? Object.keys(animation.animations) : []
    const selected = options.selectedAnimation()
    options.setSelectedAnimation(
      selected && animationIds.includes(selected) ? selected : (animationIds[0] ?? null)
    )
    select(state.selection)
    options.reloadPreview()
    if (animation) {
      void options.reloadViewerAnimations({ play: options.getAnimatePlaying() })
    }
  }

  return { draft: () => draft, install, select, restore }
}
export type EditedGeometry = ReturnType<typeof createEditedGeometry>

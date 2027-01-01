import { createMemo } from '@solidjs/signals'
import type { ModelViewerCameraState, ModelViewerHit } from '@salplabs/model-viewer/editor'
import { plainGeometry } from '../geometryDraft'
import type { ModelEditState } from './state'

/** The labels over the viewport, and what the viewport tells about the pointer and the camera. */
export function createViewportHud({
  selection,
  sidePanel,
  hoveredElement,
  setHoveredElement,
  setCameraQuaternion
}: ModelEditState) {
  return {
    /** The other selected elements. They get an outline, and only the first one has handles. */
    editExtraSelections: createMemo(() => {
      if (sidePanel() === 'animate' || selection.selectedLocatorName()) return []
      if (selection.selectedCubeIndex() !== null)
        return selection
          .selectedCubes()
          .slice(1)
          .map(entry => ({ bone: entry.bone.name, cube: entry.index }))
      return selection
        .selectedBoneGroup()
        .filter(name => name !== selection.selectedBoneName())
        .map(name => ({ bone: name, cube: null }))
    }),

    hoverLabel: createMemo(() => {
      const hovered = hoveredElement()
      if (!hovered) return null
      const { bone, cube, locator } = hovered
      if (locator) return `${bone} › ${locator}`
      return cube === null ? bone : `${bone} › cube ${cube + 1}`
    }),

    selectionLabel: createMemo(() => {
      const count = selection.selectionCount()
      if (count <= 1) return null
      return `${count} ${selection.selectedCubeIndex() !== null ? 'cubes' : 'bones'} selected`
    }),

    viewportStats: createMemo(() => {
      const bones = plainGeometry(selection.bones())
      const cubes = bones.reduce((sum, bone) => sum + bone.cubes.length, 0)
      const { texture_width: width, texture_height: height } =
        selection.activeGeometry()?.description ?? {}
      const size = width && height ? ` · ${width}×${height}` : ''
      return `${bones.length} bones · ${cubes} cubes${size}`
    }),

    onViewportHover(hit: ModelViewerHit | null) {
      setHoveredElement(hit && { bone: hit.bone, cube: hit.cube, locator: hit.locator ?? null })
    },

    onCameraChange({ quaternion, projection }: ModelViewerCameraState) {
      setCameraQuaternion(quaternion)
      const viewport = selection.viewport()
      if (projection !== viewport.projection) selection.writeViewport({ ...viewport, projection })
    }
  }
}

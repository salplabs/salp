import { screenAlignedAxes, type ModelElementRef } from '@salplabs/editor-model'
import { plainGeometry } from '../geometryDraft'
import type { ViewportTransformPayload } from '../useModelViewportEdits'
import type { ModelEditState } from './state'

export type NudgeDirection = 'left' | 'right' | 'up' | 'down'

/** Commands for what the viewport shows, and for moving the selection with the arrow keys. */
export function createViewCommands(
  { selection, previewRef, cameraQuaternion, persistModelViewState }: ModelEditState,
  { transform }: { transform: (payload: ViewportTransformPayload) => void }
) {
  return {
    selectAllCubes() {
      const refs: ModelElementRef[] = plainGeometry(selection.bones()).flatMap(bone =>
        bone.cubes.map((_, index) => ({ kind: 'cube' as const, bone: bone.name, index }))
      )
      if (refs.length) selection.setOutlinerSelection(refs, refs[0]!)
    },

    /**
     * Left and right follow the horizontal axis of the screen, up and down the vertical one.
     * A step is the snap increment, and a large one ten of them.
     */
    nudgeSelection(direction: NudgeDirection, isLarge: boolean) {
      const target = selection.editSelection()
      if (!target) return
      const axes = screenAlignedAxes(cameraQuaternion())
      const screen = direction === 'left' || direction === 'right' ? axes.right : axes.up
      const sign = (direction === 'left' || direction === 'down' ? -1 : 1) * screen.sign
      const position: [number, number, number] = [0, 0, 0]
      position[screen.axis] = sign * selection.viewport().snapStep * (isLarge ? 10 : 1)
      transform({
        selection: target,
        mode: 'move',
        position,
        rotation: [0, 0, 0],
        scale: [1, 1, 1]
      })
    },

    /** Hides the selected bones, or shows them if all are hidden. */
    hideSelection() {
      const bone = selection.currentBone()
      const isPart = selection.selectedCubeIndex() !== null || selection.selectedLocatorName()
      const names = !isPart ? selection.selectedBoneGroup() : bone ? [bone.name] : []
      if (!names.length) return
      const hide = names.some(name => selection.isBoneVisible(name))
      selection.setHiddenBones({
        ...selection.hiddenBones(),
        ...Object.fromEntries(names.map(name => [name, hide]))
      })
      persistModelViewState()
    },

    toggleProjection() {
      const isPerspective = selection.viewport().projection === 'perspective'
      selection.updateViewport({ projection: isPerspective ? 'orthographic' : 'perspective' })
    },

    frameAll() {
      previewRef()?.getViewer()?.setCameraView(selection.cameraView())
    }
  }
}
export type ViewCommands = ReturnType<typeof createViewCommands>

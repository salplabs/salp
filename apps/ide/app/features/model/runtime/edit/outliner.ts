import { createMemo } from '@solidjs/signals'
import type { ModelOutlinerTreeModel, OutlinerElementRef } from '@salplabs/editor-model'
import type { createGeometryCommands } from '../geometryCommands'
import { plainGeometry } from '../geometryDraft'
import type { useModelEditSession } from '../session/useModelEditSession'
import type { useModelElementCommands } from '../useModelElementCommands'
import type { useModelOutlinerDnd } from '../useModelOutlinerDnd'
import type { createModelLocks } from './locks'
import type { ModelEditState } from './state'

/**
 * The tree of bones, cubes and locators in Parts, and what its rows do. They always change the
 * model, also while the timeline is open and the keyboard commands change keyframes.
 */
export function createOutliner({
  state: { selection, document, modelClipboard, previewRef },
  session,
  locks,
  dragAndDrop,
  elements,
  geometry
}: {
  state: ModelEditState
  session: ReturnType<typeof useModelEditSession>
  locks: ReturnType<typeof createModelLocks>
  dragAndDrop: ReturnType<typeof useModelOutlinerDnd>
  elements: ReturnType<typeof useModelElementCommands>
  geometry: ReturnType<typeof createGeometryCommands>
}) {
  function rename(target: OutlinerElementRef, name: string) {
    const bone = selection.boneByName().get(target.bone)
    if (!bone || !/^\S+$/.test(name)) return
    if (target.kind === 'bone') {
      if (name !== target.bone && selection.boneByName().has(name)) return
      selection.selectBone(bone)
      elements.renameBone(name)
    } else if (target.kind === 'locator') {
      if (name !== target.name && bone.locators?.[name]) return
      selection.selectLocator(bone, target.name)
      elements.renameLocator(name)
    }
  }

  const actions: ModelOutlinerTreeModel['actions'] = {
    switchSeedGeometry: session.switchSeedGeometry,
    selectGeometry: index => void selection.setSelectedGeometryIndex(index),
    setSelection: selection.setOutlinerSelection,
    startOutlinerDrag: dragAndDrop.startOutlinerDrag,
    clearOutlinerDropHint: dragAndDrop.clearOutlinerDropHint,
    onOutlinerDragEnd: dragAndDrop.onOutlinerDragEnd,
    onBoneDragOver: dragAndDrop.onBoneDragOver,
    onBoneDrop: dragAndDrop.onBoneDrop,
    onCubeDragOver: dragAndDrop.onCubeDragOver,
    onCubeDrop: dragAndDrop.onCubeDrop,
    onLocatorDragOver: dragAndDrop.onLocatorDragOver,
    onLocatorDrop: dragAndDrop.onLocatorDrop,
    toggleBoneExpanded: selection.toggleBoneExpanded,
    setBoneExpanded: selection.setBoneExpanded,
    setAllBonesExpanded: selection.setAllBonesExpanded,
    isBoneVisible: selection.isBoneVisible,
    toggleBoneVisibility: selection.toggleBoneVisibility,
    showAllBones: selection.setAllBonesVisible,
    isElementLocked: locks.isElementLocked,
    toggleElementLock: locks.toggleElementLock,
    rename,
    addBone: geometry.addBone,
    addCube: geometry.addCube,
    addLocator: geometry.addLocator,
    duplicate: geometry.duplicateSelection,
    copy: () => void geometry.copySelection(),
    cut: () => void geometry.cutSelection(),
    paste: () => void geometry.pasteClipboard(),
    deleteSelection: geometry.deleteSelection,
    groupSelection: geometry.groupSelection,
    focusSelection: () => previewRef()?.focusSelection()
  }

  return createMemo<ModelOutlinerTreeModel>(() => ({
    document: document()!,
    seedGroupedGeometries: session
      .seedGroupedGeometries()
      .map(({ geometryId }) => ({ geometryId })),
    selectedSeedGeometryId: session.selectedSeedGeometryId(),
    selectedGeometryIndex: selection.selectedGeometryIndex(),
    bones: plainGeometry(selection.bones()),
    expandedBones: selection.expandedBones(),
    selectedBoneName: selection.selectedBoneName(),
    selectedBoneGroup: selection.selectedBoneGroup(),
    selectedCubes: selection
      .selectedCubes()
      .map(entry => ({ bone: entry.bone.name, index: entry.index })),
    selectedLocatorName: selection.selectedLocatorName(),
    outlinerDropHint: dragAndDrop.outlinerDropHint(),
    canPaste: modelClipboard() !== null,
    actions
  }))
}

import { createMemo, createSignal, untrack, type Signal } from '@solidjs/signals'
import type {
  GeometryDocument,
  KeyframeClipboard,
  ModelClipboardPayload
} from '@salplabs/editor-model'
import type { ModelResourceState } from '../modelEditorResource'
import { MODEL_PANEL_DESCRIPTORS, type StudioFocus } from '../modelPanels'
import { sharedModelClipboard } from './clipboard'
import type { ModelRuntime } from './runtime'
import type { ModelAnimationBinding } from './useModelAnimationBinding'
import type { useModelPreviewPanel } from './useModelPreviewPanel'
import { assertPhase } from '@salplabs/task-queue'
import { storedRecord, useModelSelectionState } from './useModelSelectionState'
import { DEFAULT_UV_PX_PER_TEXEL } from './useModelUvEdit'

type Context = {
  runtime: ModelRuntime
  restoreResourceState: (state: ModelResourceState) => void
  emitState: () => void
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  animation: ModelAnimationBinding
  persistModelEditLayout: () => void
  stopSelectedAnimation: () => void
}
export function createModelControllerState(bindings: Context) {
  // Share copied elements and keyframes across model tabs.
  const [modelClipboard, setModelClipboard] =
    sharedModelClipboard<ModelClipboardPayload>('elements')
  const [keyframeClipboard, setKeyframeClipboard] =
    sharedModelClipboard<KeyframeClipboard>('keyframes')
  const sessionViewState = bindings.runtime.viewState
  const modelResource = bindings.runtime.resource
  const modelIssueError = createMemo(
    () =>
      modelResource()?.error.value ??
      Object.values(modelResource()?.sourceDocuments.value ?? {})
        .map(resource => resource?.sourceError.value ?? resource?.editError.value)
        .find(Boolean) ??
      null
  )
  const modelSourceConflict = createMemo(
    () =>
      modelResource()?.conflict.value ||
      Object.values(modelResource()?.sourceDocuments.value ?? {}).some(
        resource => resource?.sourceConflict.value
      )
  )
  async function resolveModelSourceConflict(useExternal: boolean) {
    const modelResourceValue1 = modelResource()
    const resource = modelResourceValue1
    if (!resource) return
    for (const source of Object.values(resource.sourceDocuments.value)) {
      if (source?.sourceConflict.value) await source.resolveConflict(useExternal)
    }
    await resource.flush()
    if (resource !== modelResourceValue1) return
    if (resource.value.value) bindings.restoreResourceState(resource.value.value)
    bindings.emitState()
  }
  const storedModelView = storedRecord(sessionViewState()?.modelView)
  const [document, setDocument] = createSignal<GeometryDocument | null>(null, { equals: false })
  const [loading, setLoading] = createSignal(true)
  const [lockedElements, setLockedElements] = createSignal<Record<string, boolean>>({})
  const [texturePath, setTexturePath] = createSignal<string | null>(
    typeof storedModelView.texturePath === 'string' ? storedModelView.texturePath : null
  )
  const [texturePaths, setTexturePaths] = createSignal<string[]>([])
  const [previewRef, setPreviewRef] = createSignal<
    ReturnType<typeof useModelPreviewPanel>['exposed'] | null
  >(null)
  const [modelTexturePanelRef, setModelTexturePanelRef] = createSignal<{
    viewportRef: HTMLElement | null
  } | null>(null)
  const [outlinerTreeRef, setOutlinerTreeRef] = createSignal<{ focusFilter(): void } | null>(null)
  const [uvPxPerTexel, setUvPxPerTexel] = createSignal(DEFAULT_UV_PX_PER_TEXEL)
  /** Viewport HUD state mirrored from the viewer. */
  const [cameraQuaternion, setCameraQuaternion] = createSignal<[number, number, number, number]>([
    0, 0, 0, 1
  ])
  const [hoveredElement, setHoveredElement] = createSignal<{
    bone: string
    cube: number | null
    locator?: string | null
  } | null>(null)
  /** Timeline presentation: dope sheet (keys per bone/channel) or curves. */
  const [timelineView, writeTimelineView] = createSignal<'dope' | 'graph'>(
    storedModelView.timelineView === 'graph' ? 'graph' : 'dope'
  )

  // ── Selection & view state ────────────────────────────────────────────

  const selection = useModelSelectionState({
    storedModelView,
    document,
    sidePanel: () => sidePanel(),
    isElementLocked: (bone, cube = null, locator = null) =>
      bindings.isElementLocked(bone, cube, locator),
    emitState: () => bindings.emitState(),
    getPreview: () => previewRef(),
    getViewPersistExtras: () => ({
      texturePath: texturePath(),
      uvPxPerTexel: uvPxPerTexel(),
      selectedAnimation: bindings.animation.clips.selectedAnimation,
      animateTime: bindings.animation.animateTime()
    }),
    writeSessionModelView: next => {
      if (!sessionViewState()) return
      bindings.runtime.updateViewState(draft => {
        draft.modelView = { ...next, timelineView: timelineView() }
      })
    }
  })
  const {
    restoredSidePanel,
    selectedGeometryIndex,
    setSelectedGeometryIndex,
    selectedBoneName,
    setSelectedBoneName,
    selectedBoneGroup,
    setSelectedBoneGroup,
    selectedCubeIndex,
    setSelectedCubeIndex,
    selectedCubes,
    selectionCount,
    selectedLocatorName,
    setSelectedLocatorName,
    tool,
    writeTool,
    cameraView,
    viewport,
    writeViewport,
    updateViewport,
    snap,
    selectedFace,
    setSelectedFace,
    expandedBones,
    setExpandedBones,
    hiddenBones,
    setHiddenBones,
    activeGeometry,
    bones,
    boneByName,
    currentBone,
    currentCube,
    currentLocator,
    selectionKind,
    currentElementLocked,
    editSelection,
    viewportEditTool,
    hiddenBoneNames,
    boneDepth,
    boneSubtree,
    selectedBoneRoots,
    captureSelection,
    restoreSelection,
    restoringSelection,
    setBoneExpanded,
    toggleBoneExpanded,
    isBoneVisible,
    toggleBoneVisibility,
    renameOutlinerKeys,
    selectBone,
    applyOutlinerSelection,
    setOutlinerSelection,
    toggleSelection,
    clearSelection,
    selectCube,
    selectLocator,
    revealBone,
    setAllBonesExpanded,
    setAllBonesVisible,
    persistModelViewState,
    setSnap,
    snapModelValue,
    setCameraView,
    seedSelectionFromGeometry,
    clearOutlinerVisibility
  } = selection

  const modelPanelLayout = bindings.runtime.panels(MODEL_PANEL_DESCRIPTORS, {
    // The dock comes back with what it shows, the keys of a clip, unless it was closed.
    restore: saved => {
      const dock = restoredSidePanel === 'animate' && saved.open?.dock !== false
      return { ...saved, open: { ...saved.open, dock } }
    },
    // A clip's keys and a controller's states belong to what the inspector is on:
    // the dock closes and comes back with it.
    onTransition: ({ id, visible }) => {
      const focus = untrack(readFocus)
      if (id === 'inspector' && (focus === 'motion' || focus === 'behaviour'))
        modelPanelLayout.setOpen('dock', visible)
    },
    // The tab bar shows whether Parts is collapsed.
    onChange: () => bindings.emitState()
  })
  /** What Parts has the artist working on; the inspector and the dock follow it. */
  const [readFocus, writeFocus] = createSignal<StudioFocus>(
    restoredSidePanel === 'animate' ? 'motion' : restoredSidePanel === 'texture' ? 'look' : 'model'
  )
  const [studioFocus, setStudioFocus]: Signal<StudioFocus> = [
    readFocus,
    ((value: StudioFocus | ((previous: StudioFocus) => StudioFocus)) => {
      const previous = untrack(readFocus)
      const next: StudioFocus = typeof value === 'function' ? value(previous) : value
      if (next === previous) return next
      writeFocus(() => next)
      // Time lives in the dock: a clip's keys, or a controller's states.
      modelPanelLayout.setOpen('dock', next === 'motion' || next === 'behaviour')
      if (next === 'motion') writeTool('select')
      if (previous === 'motion') bindings.stopSelectedAnimation()
      bindings.persistModelEditLayout()
      bindings.emitState()
      return next
    }) as Signal<StudioFocus>[1]
  ]
  /** The editing context older code reads: animating (motion), texturing (look) or neither. */
  const readSidePanel = createMemo<'none' | 'texture' | 'animate'>(() =>
    readFocus() === 'motion' ? 'animate' : readFocus() === 'look' ? 'texture' : 'none'
  )
  const [sidePanel, setSidePanel]: Signal<'none' | 'texture' | 'animate'> = [
    readSidePanel,
    value => {
      const previous = untrack(readSidePanel)
      const requested = typeof value === 'function' ? value(previous) : value
      assertPhase(requested, ['none', 'texture', 'animate'] as const, 'setSidePanel:target')
      setStudioFocus(
        requested === 'animate' ? 'motion' : requested === 'texture' ? 'look' : 'model'
      )
      return requested
    }
  ]
  const [outlinerCollapsed]: Signal<boolean> = [
    createMemo(() => modelPanelLayout.state.collapsed.parts ?? false),
    value => {
      const next =
        typeof value === 'function'
          ? value(modelPanelLayout.snapshot().collapsed.parts ?? false)
          : value
      modelPanelLayout.setCollapsed('parts', next)
      return next
    }
  ]

  return {
    modelClipboard,
    setModelClipboard,
    keyframeClipboard,
    setKeyframeClipboard,
    modelResource,
    modelIssueError,
    modelSourceConflict,
    resolveModelSourceConflict,
    storedModelView,
    document,
    setDocument,
    loading,
    setLoading,
    lockedElements,
    setLockedElements,
    texturePath,
    setTexturePath,
    texturePaths,
    setTexturePaths,
    previewRef,
    setPreviewRef,
    modelTexturePanelRef,
    setModelTexturePanelRef,
    outlinerTreeRef,
    setOutlinerTreeRef,
    uvPxPerTexel,
    setUvPxPerTexel,
    cameraQuaternion,
    setCameraQuaternion,
    hoveredElement,
    setHoveredElement,
    timelineView,
    writeTimelineView,
    modelPanelLayout,
    selectedGeometryIndex,
    setSelectedGeometryIndex,
    selectedBoneName,
    setSelectedBoneName,
    selectedBoneGroup,
    setSelectedBoneGroup,
    selectedCubeIndex,
    setSelectedCubeIndex,
    selectedCubes,
    selectionCount,
    selectedLocatorName,
    setSelectedLocatorName,
    tool,
    writeTool,
    cameraView,
    viewport,
    writeViewport,
    updateViewport,
    snap,
    selectedFace,
    setSelectedFace,
    expandedBones,
    setExpandedBones,
    hiddenBones,
    setHiddenBones,
    activeGeometry,
    bones,
    boneByName,
    currentBone,
    currentCube,
    currentLocator,
    selectionKind,
    currentElementLocked,
    editSelection,
    viewportEditTool,
    hiddenBoneNames,
    boneDepth,
    boneSubtree,
    selectedBoneRoots,
    captureSelection,
    restoreSelection,
    restoringSelection,
    setBoneExpanded,
    toggleBoneExpanded,
    isBoneVisible,
    toggleBoneVisibility,
    renameOutlinerKeys,
    selectBone,
    applyOutlinerSelection,
    setOutlinerSelection,
    toggleSelection,
    clearSelection,
    selectCube,
    selectLocator,
    revealBone,
    setAllBonesExpanded,
    setAllBonesVisible,
    persistModelViewState,
    setSnap,
    snapModelValue,
    setCameraView,
    seedSelectionFromGeometry,
    clearOutlinerVisibility,
    sidePanel,
    setSidePanel,
    studioFocus,
    setStudioFocus,
    outlinerCollapsed
  }
}

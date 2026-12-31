import { createMemo as computed, createSignal as ref, untrack, type Signal } from '@solidjs/signals'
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
  const modelClipboard = sharedModelClipboard<ModelClipboardPayload>('elements')
  const keyframeClipboard = sharedModelClipboard<KeyframeClipboard>('keyframes')
  const sessionViewState = bindings.runtime.viewState
  const modelResource = bindings.runtime.resource
  const modelIssueError = computed(
    () =>
      modelResource()?.error.value ??
      Object.values(modelResource()?.sourceDocuments.value ?? {})
        .map(resource => resource?.sourceError.value ?? resource?.editError.value)
        .find(Boolean) ??
      null
  )
  const modelSourceConflict = computed(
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
  const document = ref<GeometryDocument | null>(null, { equals: false })
  const loading = ref(true)
  const lockedElements = ref<Record<string, boolean>>({})
  const texturePath = ref<string | null>(
    typeof storedModelView.texturePath === 'string' ? storedModelView.texturePath : null
  )
  const texturePaths = ref<string[]>([])
  const previewRef = ref<ReturnType<typeof useModelPreviewPanel>['exposed'] | null>(null)
  const modelTexturePanelRef = ref<{ viewportRef: HTMLElement | null } | null>(null)
  const outlinerTreeRef = ref<{ focusFilter(): void } | null>(null)
  const uvPxPerTexel = ref(DEFAULT_UV_PX_PER_TEXEL)
  /** Viewport HUD state mirrored from the viewer. */
  const cameraQuaternion = ref<[number, number, number, number]>([0, 0, 0, 1])
  const hoveredElement = ref<{ bone: string; cube: number | null; locator?: string | null } | null>(
    null
  )
  /** Timeline presentation: dope sheet (keys per bone/channel) or curves. */
  const timelineView = ref<'dope' | 'graph'>(
    storedModelView.timelineView === 'graph' ? 'graph' : 'dope'
  )

  // ── Selection & view state ────────────────────────────────────────────

  const selection = useModelSelectionState({
    storedModelView,
    document,
    sidePanel: () => sidePanel[0](),
    isElementLocked: (bone, cube = null, locator = null) =>
      bindings.isElementLocked(bone, cube, locator),
    emitState: () => bindings.emitState(),
    getPreview: () => previewRef[0](),
    getViewPersistExtras: () => ({
      texturePath: texturePath[0](),
      uvPxPerTexel: uvPxPerTexel[0](),
      layout: modelPanelLayout.snapshot(),
      selectedAnimation: bindings.animation.clips.selectedAnimation,
      animateTime: bindings.animation.animateTime[0]()
    }),
    writeSessionModelView: next => {
      if (!sessionViewState()) return
      bindings.runtime.updateViewState(draft => {
        draft.modelView = { ...next, timelineView: timelineView[0]() }
      })
    }
  })
  const {
    restoredSidePanel,
    restoredPanelLayout,
    selectedGeometryIndex,
    selectedBoneName,
    selectedBoneGroup,
    selectedCubeIndex,
    selectedCubes,
    selectionCount,
    selectedLocatorName,
    tool,
    cameraView,
    viewport,
    updateViewport,
    snap,
    selectedFace,
    expandedBones,
    hiddenBones,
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

  const modelPanelLayout = bindings.runtime.panels(
    MODEL_PANEL_DESCRIPTORS,
    {
      ...restoredPanelLayout,
      open: {
        parts: true,
        // Closed until Parts (or the scenario toggle) reveals it for a selection.
        inspector: false,
        dock: restoredSidePanel === 'animate'
      }
    },
    {
      onResizeEnd: () => bindings.persistModelEditLayout(),
      // A clip's keys and a controller's states belong to what the inspector is on:
      // the dock closes and comes back with it.
      onTransition: ({ id, visible }) => {
        const focus = untrack(readFocus)
        if (id === 'inspector' && (focus === 'motion' || focus === 'behaviour'))
          modelPanelLayout.setOpen('dock', visible)
      },
      onChange: () => {
        bindings.persistModelEditLayout()
        bindings.emitState()
      }
    }
  )
  /** What Parts has the artist working on; the inspector and the dock follow it. */
  const [readFocus, writeFocus] = ref<StudioFocus>(
    restoredSidePanel === 'animate' ? 'motion' : restoredSidePanel === 'texture' ? 'look' : 'model'
  )
  const studioFocus: Signal<StudioFocus> = [
    readFocus,
    ((value: StudioFocus | ((previous: StudioFocus) => StudioFocus)) => {
      const previous = untrack(readFocus)
      const next: StudioFocus = typeof value === 'function' ? value(previous) : value
      if (next === previous) return next
      writeFocus(() => next)
      // Time lives in the dock: a clip's keys, or a controller's states.
      modelPanelLayout.setOpen('dock', next === 'motion' || next === 'behaviour')
      if (next === 'motion') tool[1]('select')
      if (previous === 'motion') bindings.stopSelectedAnimation()
      bindings.persistModelEditLayout()
      bindings.emitState()
      return next
    }) as Signal<StudioFocus>[1]
  ]
  /** The editing context older code reads: animating (motion), texturing (look) or neither. */
  const readSidePanel = computed<'none' | 'texture' | 'animate'>(() =>
    readFocus() === 'motion' ? 'animate' : readFocus() === 'look' ? 'texture' : 'none'
  )
  const sidePanel: Signal<'none' | 'texture' | 'animate'> = [
    readSidePanel,
    value => {
      const previous = untrack(readSidePanel)
      const requested = typeof value === 'function' ? value(previous) : value
      assertPhase(requested, ['none', 'texture', 'animate'] as const, 'setSidePanel:target')
      studioFocus[1](
        requested === 'animate' ? 'motion' : requested === 'texture' ? 'look' : 'model'
      )
      return requested
    }
  ]
  const outlinerCollapsed: Signal<boolean> = [
    computed(() => modelPanelLayout.state.collapsed.parts ?? false),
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
    keyframeClipboard,
    modelResource,
    modelIssueError,
    modelSourceConflict,
    resolveModelSourceConflict,
    storedModelView,
    document,
    loading,
    lockedElements,
    texturePath,
    texturePaths,
    previewRef,
    modelTexturePanelRef,
    outlinerTreeRef,
    uvPxPerTexel,
    cameraQuaternion,
    hoveredElement,
    timelineView,
    modelPanelLayout,
    selectedGeometryIndex,
    selectedBoneName,
    selectedBoneGroup,
    selectedCubeIndex,
    selectedCubes,
    selectionCount,
    selectedLocatorName,
    tool,
    cameraView,
    viewport,
    updateViewport,
    snap,
    selectedFace,
    expandedBones,
    hiddenBones,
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
    studioFocus,
    outlinerCollapsed
  }
}

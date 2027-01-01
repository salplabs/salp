import { createEffect, createMemo, createSignal, onCleanup, untrack } from '@solidjs/signals'
import type { ContributedFileOpenOptions } from '@salplabs/ide-core'
import { FACE_NAMES, projectBlockUv } from '@salplabs/editor-model'
import { whenSettled } from '~/runtime/settled'
import { modelPreviewSeedKindForPath } from '../modelKinds'
import { useModelAnimationBinding } from './animation/useModelAnimationBinding'
import type { ModelEditPanelCallbacks, ModelEditPanelProps } from './controllerTypes'
import { createAnimationGraph } from './edit/graph'
import { createStudioHistory } from './edit/history'
import { createViewportHud } from './edit/hud'
import { bindStudioKeys } from './edit/keyboard'
import { createKeyframeCommands } from './edit/keyframes'
import { createModelLocks, type IsElementLocked } from './edit/locks'
import { createOpenAnimation } from './edit/openAnimation'
import { createOutliner } from './edit/outliner'
import { createPreviewGeometry } from './edit/previewGeometry'
import { bindModelLoading } from './edit/reloading'
import { createStateReport } from './edit/report'
import { createModelEditState } from './edit/state'
import { createUvTexture } from './edit/uvTexture'
import { createViewCommands } from './edit/viewCommands'
import { createGeometryWarnings } from './edit/warnings'
import { createGeometryCommands } from './geometryCommands'
import type { ModelRuntime } from './runtime'
import { useModelEditSession } from './session/useModelEditSession'
import { useModelElementCommands } from './useModelElementCommands'
import { useModelOutlinerDnd } from './useModelOutlinerDnd'
import type { ModelEditTool } from './useModelSelectionState'
import {
  useModelUvEdit,
  UV_PX_PER_TEXEL_MAX,
  UV_PX_PER_TEXEL_MIN,
  UV_SNAP_STEPS
} from './useModelUvEdit'
import { useModelViewportEdits } from './useModelViewportEdits'

export type {
  ModelEditPanelCallbacks,
  ModelEditPanelInput,
  ModelEditPanelProps,
  ModelEditPanelState
} from './controllerTypes'

/** Connects the parts of Model Studio. Each is created after those it uses. */
export function useModelEditPanel(
  props: ModelEditPanelProps,
  callbacks: () => ModelEditPanelCallbacks | undefined,
  runtime: ModelRuntime
) {
  // Two things that almost every part uses, and that come from later ones.
  const emitState = () => report.emitState()
  const isElementLocked: IsElementLocked = (bone, cube = null, locator = null) =>
    locks.isElementLocked(bone, cube, locator)

  const state = createModelEditState({
    runtime,
    animation: () => animation,
    restoreResourceState: saved => session.restoreResourceState(saved),
    isElementLocked,
    emitState
  })
  const { selection, sidePanel, previewRef } = state
  const isAnimating = () => sidePanel() === 'animate'

  // Files
  const openAnimation = createOpenAnimation(props, state)
  const animation = useModelAnimationBinding({
    props,
    ...state,
    ...selection,
    ...openAnimation,
    persistModelEditLayout: state.persistLayout,
    emitState,
    getPreviewPanel: previewRef,
    isElementLocked,
    applyAnimationEdit: next => session.applyAnimationEdit(next),
    bindAnimationSource: (...args) => session.bindAnimationSource(...args),
    readAnimationSource: (path, isCurrent) => session.readAnimationSource(path, isCurrent),
    undo: () => session.undo(),
    redo: () => session.redo()
  })
  const { clock, keys, transport, timeline } = animation
  const preview = createPreviewGeometry(state)
  const [activeGeometryPath, setActiveGeometryPath] = createSignal<string | null>(
    state.modelResource()?.value.value?.geometryPath ?? null
  )
  const session = useModelEditSession({
    props,
    ...state,
    ...selection,
    ...openAnimation,
    activeGeometryPath,
    setActiveGeometryPath,
    stopAnimateTransport: transport.stopAnimateTransport,
    syncPreviewGeometry: preview.reset,
    reloadPreview: () => void previewRef()?.reload(),
    reloadViewerAnimations: animation.reloadViewer,
    emitState,
    emitError: message => callbacks()?.onError?.(message),
    maybeApplyInitialAnimateMode: animation.applyInitialTool,
    preloadAnimationData: animation.preload,
    applyPreviewChange: preview.change,
    persistViewState: selection.writeModelViewState,
    invalidateAnimationRequests: animation.invalidateRequests,
    getAnimatePlaying: transport.animatePlaying,
    getActiveGeometryIdentifier: () => selection.activeGeometry()?.description.identifier
  })
  const { mutate, beginGesture, endGesture } = session
  const texture = createUvTexture(props, state)
  bindModelLoading(props, { state, openAnimation, animation, preview, session })

  // State for the others
  const locks = createModelLocks({
    ...state,
    bones: selection.bones,
    mutateMetadata: session.mutateMetadata,
    persistModelViewState: selection.persistModelViewState,
    emitState
  })
  const report = createStateReport(props, callbacks, runtime, {
    state,
    openAnimation,
    animation,
    texture
  })

  // Commands
  const keepUvFitted = () => selection.viewport().keepUvFitted
  const viewportEdits = useModelViewportEdits({
    ...selection,
    sidePanel,
    snapStep: createMemo(() => selection.viewport().snapStep),
    animate: {
      playing: transport.animatePlaying,
      playingAnimationIds: clock.playingAnimationIds,
      setPlayingAnimationIds: clock.setPlayingAnimationIds,
      selectedAnimation: openAnimation.selectedAnimation,
      animationDocument: openAnimation.animationDocument,
      animateTime: clock.animateTime,
      setAnimateTime: clock.setAnimateTime,
      selectedKeyframeTime: keys.time,
      setSelectedKeyframeTime: keys.setTime,
      setSelectedKeyframeChannel: keys.setChannel,
      setSelectedAnimationMarker: keys.setMarker,
      posedBoneNames: keys.posedBoneNames,
      setPosedBoneNames: keys.setPosedBoneNames,
      setAnimateStatus: openAnimation.setAnimateStatus,
      capturePoses: animation.capturePoses,
      applyDocument: animation.applyDocument,
      stopViewerClip: (viewer, id) => transport.stopViewerAnimation(viewer as never, id),
      stopTransport: transport.stopAnimateTransport,
      getViewer: () => previewRef()?.getViewer() ?? null,
      seek: timeline.onAnimateSeek
    },
    isElementLocked,
    keepUvFitted,
    emitState,
    mutate,
    beginGesture,
    endGesture
  })
  const view = createViewCommands(state, { transform: viewportEdits.onViewportTransform })
  const elements = useModelElementCommands({
    ...state,
    ...selection,
    ...openAnimation,
    keepUvFitted,
    mutate,
    isElementLocked,
    emitState,
    applyAnimationDocument: animation.applyDocument,
    locatorPatch: preview.locatorPatch,
    cubePatch: preview.cubePatch,
    bonePatch: preview.bonePatch
  })
  const geometry = createGeometryCommands({
    ...state,
    ...selection,
    setAnimateStatus: openAnimation.setAnimateStatus,
    // A block's new cubes are mapped as vanilla blocks are, cut from a 16×16 texture.
    prepareNewCube: (cube, bone) => {
      if (modelPreviewSeedKindForPath(props.path) === 'block')
        projectBlockUv({ cube, bone, faces: FACE_NAMES })
    },
    isElementLocked,
    mutate,
    emitState
  })
  const keyframes = createKeyframeCommands({
    state,
    openAnimation,
    animation,
    isElementLocked,
    emitState
  })
  const graph = createAnimationGraph({
    state,
    openAnimation,
    animation,
    isElementLocked,
    emitState
  })
  const uvEdits = useModelUvEdit({
    ...state,
    ...selection,
    isElementLocked,
    textureWidth: texture.textureWidth,
    textureHeight: texture.textureHeight,
    getViewport: () => state.modelTexturePanelRef()?.viewportRef ?? null,
    emitState,
    mutate,
    cubePatch: preview.cubePatch,
    beginGesture,
    endGesture,
    publish: session.publish
  })
  createEffect(
    () => [
      selection.selectedBoneName(),
      selection.selectedCubeIndex(),
      selection.selectedLocatorName(),
      selection.selectedFace()
    ],
    ([bone]) => {
      // The UV workspace may settle after mount.
      if (bone)
        void whenSettled(() => requestAnimationFrame(() => uvEdits.scrollUvSelectionIntoView()))
    },
    { defer: true }
  )
  const history = createStudioHistory(state, { session, animation })

  /** In Animate the selection being deleted is a keyframe, never geometry. */
  function deleteSelection() {
    if (isAnimating()) keyframes.remove()
    else geometry.deleteSelection()
  }

  function setTool(next: ModelEditTool | 'texture' | 'animate') {
    // Panel toggles are independent from transform tools.
    if (next === 'animate' || next === 'texture') {
      const focus = next === 'animate' ? 'motion' : 'look'
      state.setStudioFocus(current => (current === focus ? 'model' : focus))
      return
    }
    endGesture()
    selection.writeTool(next)
    emitState()
  }

  // Views
  const outlinerModel = createOutliner({
    state,
    session,
    locks,
    dragAndDrop: useModelOutlinerDnd({ ...selection, isElementLocked, mutate }),
    elements,
    geometry
  })
  bindStudioKeys(runtime, {
    state,
    animation,
    view,
    history,
    deleteSelection,
    useSelectTool: () => setTool('select')
  })
  // The viewer stands still while hidden, so there is no time to read from it.
  createEffect(
    runtime.isShown,
    isShown => {
      if (!isShown) transport.stopAnimateTransport()
      else if (untrack(clock.playingAnimationIds).length) transport.startAnimateTransport()
    },
    { defer: true }
  )
  onCleanup(() => {
    session.dispose()
    transport.stopAnimateTransport()
    transport.stopViewerAnimation(previewRef()?.getViewer() ?? null)
  })

  const exposed = {
    panels: state.modelPanelLayout,
    /** What Parts has the artist on: the model, its look, motion or behaviour. */
    studioFocus: state.studioFocus,
    capabilities: {
      model: {
        setTool,
        setSnap: selection.setSnap,
        focusSelection: () => previewRef()?.focusSelection(),
        frameAll: view.frameAll,
        setCameraView: selection.setCameraView,
        toggleProjection: view.toggleProjection,
        updateViewport: selection.updateViewport,
        toggleAnimatePlayback: animation.toggleSelected,
        stopAnimatePlayback: transport.stopSelectedAnimation,
        addAnimateKeyframe: () =>
          timeline.addAnimateKeyframeAtTime(keys.time() ?? clock.animateTime()),
        addBone: () => geometry.addBone(false),
        addChildBone: () => geometry.addBone(true),
        addCube: geometry.addCube,
        addLocator: geometry.addLocator,
        duplicateSelection: geometry.duplicateSelection,
        groupSelection: geometry.groupSelection,
        hideSelection: view.hideSelection,
        showAllBones: selection.setAllBonesVisible,
        focusOutlinerFilter: () => state.outlinerTreeRef()?.focusFilter(),
        deleteSelection
      }
    },
    beforeClose: session.beforeClose,
    reload: session.loadDocument,
    flush: session.flush,
    hasPendingEdits: session.hasPendingEdits,
    heldBytes: () => previewRef()?.heldBytes() ?? 0,
    undo: history.undo,
    redo: history.redo,
    canUndo: history.canUndo,
    canRedo: history.canRedo,
    copySelection: () => (isAnimating() ? keyframes.copy() : geometry.copySelection()),
    cutSelection() {
      if (!isAnimating()) return geometry.cutSelection()
      if (!keyframes.copy()) return false
      keyframes.remove()
      return true
    },
    pasteClipboard: () => (isAnimating() ? keyframes.paste() : geometry.pasteClipboard()),
    canCopySelection: () =>
      isAnimating() ? keyframes.canCopy() : selection.selectionKind() !== null,
    canCutSelection: () =>
      isAnimating() ? keyframes.canCopy() : selection.selectionKind() !== null,
    canPasteClipboard: () =>
      isAnimating() ? keyframes.canPaste() : state.modelClipboard() !== null,
    selectAll: view.selectAllCubes
  }

  return {
    ...texture,
    ...createGeometryWarnings(state),
    ...createViewportHud(state),
    ...uvEdits,
    ...elements,

    // Files
    document: state.document,
    setDocument: state.setDocument,
    loading: state.loading,
    error: session.error,
    status: session.status,
    modelIssueError: state.modelIssueError,
    modelSourceConflict: state.modelSourceConflict,
    resolveModelSourceConflict: state.resolveModelSourceConflict,
    /** The entity draws no geometry yet: Model Studio offers to set one up. */
    missingGeometry: session.missingGeometry,
    missingAssets: session.missingAssets,
    assetError: session.assetError,
    async retryLinkedAssets() {
      await session.resolveTexturesForActiveGeometry()
      if (!session.assetError()) await animation.preload()
    },
    /** Edit the geometry the studio just gave the entity. */
    useGeometry: session.useGeometry,
    attachableContext: session.attachableContext,
    texturePath: state.texturePath,
    setTexturePath: state.setTexturePath,
    texturePaths: state.texturePaths,
    setTexturePaths: state.setTexturePaths,
    /** Open a project file beside the studio, with an opener (`text`, `image`, `model-edit`). */
    openFile(path: string, openerId = 'text', options?: ContributedFileOpenOptions) {
      callbacks()?.onOpenWith?.(openerId, path, options)
    },
    /** Open a project file in the editor the user picked for its kind. */
    openPath(path: string) {
      callbacks()?.onOpenPath?.(path)
    },

    // Panels
    modelPanelLayout: state.modelPanelLayout,
    studioFocus: state.studioFocus,
    setStudioFocus: state.setStudioFocus,
    sidePanel,
    setPreviewRef: state.setPreviewRef,
    setModelTexturePanelRef: state.setModelTexturePanelRef,
    setOutlinerTreeRef: state.setOutlinerTreeRef,

    // Selection and tools
    bones: selection.bones,
    activeGeometry: selection.activeGeometry,
    currentBone: selection.currentBone,
    currentCube: selection.currentCube,
    currentLocator: selection.currentLocator,
    currentElementLocked: selection.currentElementLocked,
    selectedCubeIndex: selection.selectedCubeIndex,
    selectedLocatorName: selection.selectedLocatorName,
    selectedFace: selection.selectedFace,
    selectionCount: selection.selectionCount,
    editSelection: selection.editSelection,
    viewportEditTool: selection.viewportEditTool,
    hiddenBoneNames: selection.hiddenBoneNames,
    tool: selection.tool,
    setTool,
    snap: selection.snap,
    setSnap: selection.setSnap,
    outlinerModel,
    beginGesture,
    endGesture,

    // Viewport
    viewport: selection.viewport,
    updateViewport: selection.updateViewport,
    cameraView: selection.cameraView,
    setCameraView: selection.setCameraView,
    cameraQuaternion: state.cameraQuaternion,
    toggleProjection: view.toggleProjection,
    frameAll: view.frameAll,
    previewGeometryOverride: preview.geometry,
    onViewportSelect: viewportEdits.onViewportSelect,
    onViewportTransform: viewportEdits.onViewportTransform,
    onViewportTransformLive: viewportEdits.onViewportTransformLive,

    // UV map
    uvPxPerTexel: state.uvPxPerTexel,
    UV_PX_PER_TEXEL_MIN,
    UV_PX_PER_TEXEL_MAX,
    UV_SNAP_STEPS,

    // Animation
    animationTimeline: timeline,
    animationClips: animation.clips,
    animationPlayback: animation.playback,
    onPreviewModelReady: animation.onPreviewModelReady,
    timelineView: state.timelineView,
    setTimelineView: graph.setTimelineView,
    graph: graph.view,
    exposed
  }
}

export type ModelEditPanelView = ReturnType<typeof useModelEditPanel>

export type ModelAnimationGraph = ModelEditPanelView['graph']

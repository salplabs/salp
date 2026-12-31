import { plainGeometry } from './geometryDraft'
import type { ContributedFileOpenOptions } from '@salplabs/ide-core'
import { untrack } from '@solidjs/signals'
import { whenSettled as nextTick } from '~/runtime/settled'
import {
  createMemo as computed,
  onCleanup as onBeforeUnmount,
  onSettled as onMounted,
  createSignal as ref,
  createSignal as shallowRef,
  createEffect
} from '@solidjs/signals'
import {
  copyKeyframes,
  createEditableGeometryPreview,
  FACE_NAMES,
  isFaceUv,
  projectBlockUv,
  pasteKeyframes,
  screenAlignedAxes,
  type AnimationDocument,
  type GeometryEntry,
  type ModelOutlinerTreeModel,
  type OutlinerElementRef
} from '@salplabs/editor-model'
import { createModelControllerState } from './controllerState'
import { modelPreviewSeedKindForPath } from '../modelKinds'
import { createGeometryCommands } from './geometryCommands'
import { createModelGraphEdits } from './modelGraphEdits'
import { createModelLocks } from './modelLocks'
import type { ModelRuntime } from './runtime'

import type {
  GeometryChange,
  ModelViewerCameraState,
  ModelViewerHit
} from '@salplabs/model-viewer/editor'
import { isContentEditableTarget, isUiInputTarget } from '~/utils/keyboard'
import { useModelElementCommands } from './useModelElementCommands'

import { normalizeAssetPath } from '~/workbench/editor/documentIdentity'
import { useModelAnimationBinding } from './useModelAnimationBinding'
import { useModelEditSession } from './useModelEditSession'
import { useModelOutlinerDnd } from './useModelOutlinerDnd'
import type { ModelEditTool } from './useModelSelectionState'
import {
  DEFAULT_UV_PX_PER_TEXEL,
  useModelUvEdit,
  UV_PX_PER_TEXEL_MAX,
  UV_PX_PER_TEXEL_MIN,
  UV_SNAP_STEPS
} from './useModelUvEdit'
import { useModelUvTexture } from './useModelUvTexture'
import { useModelViewportEdits } from './useModelViewportEdits'

import { modelEditorFooterHints } from '../modelFooterHints'

import type { ModelEditPanelEmits, ModelEditPanelProps } from './controllerTypes'

export type {
  ModelEditPanelEmits,
  ModelEditPanelInput,
  ModelEditPanelProps,
  ModelEditPanelState
} from './controllerTypes'

export function useModelEditPanel(
  props: ModelEditPanelProps,
  emit: import('./runtime').Emit<ModelEditPanelEmits>,
  runtime: ModelRuntime
) {
  const {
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
  } = createModelControllerState({
    get runtime() {
      return runtime
    },
    get restoreResourceState() {
      return restoreResourceState
    },
    get emitState() {
      return emitState
    },
    get isElementLocked() {
      return isElementLocked
    },
    get animation() {
      return animation
    },
    get persistModelEditLayout() {
      return persistModelEditLayout
    },
    get stopSelectedAnimation() {
      return stopSelectedAnimation
    }
  })

  // ── Animation ─────────────────────────────────────────────────────────

  const connectedAnimationPaths = ref<string[]>([])
  const modelResourceValue1 = modelResource()
  const sharedActiveGeometryPath = ref<string | null>(
    modelResourceValue1?.value.value?.geometryPath ?? null
  )
  const animationDocument = shallowRef<AnimationDocument | null>(null)
  const activeAnimationPath = ref<string | null>(
    modelResourceValue1?.value.value?.animationPath ?? props.animationPath ?? null
  )
  const animationIds = ref<string[]>([])
  const selectedAnimation = ref<string | null>(
    typeof storedModelView.selectedAnimation === 'string' ? storedModelView.selectedAnimation : null
  )
  const animateStatus = ref<string | null>(null)
  const animation = useModelAnimationBinding({
    props,
    storedModelView,
    modelResource,
    document,
    loading,
    sidePanel,
    tool,
    bones,
    selectedBoneName,
    selectedBoneGroup,
    selectedCubeIndex,
    selectedLocatorName,
    currentElementLocked,
    selectBoneByName,
    activeGeometry,
    connectedAnimationPaths,
    animationDocument,
    activeAnimationPath,
    animationIds,
    selectedAnimation,
    animateStatus,
    persistModelEditLayout: () => persistModelEditLayout(),
    emitState: () => emitState(),
    getPreviewPanel: () => previewRef[0](),
    isElementLocked: (bone, cube = null, locator = null) => isElementLocked(bone, cube, locator),
    selectBone,
    applyAnimationEdit: next => session.applyAnimationEdit(next),
    bindAnimationSource: (next, path, source) => session.bindAnimationSource(next, path, source),
    readAnimationSource: (path, isCurrent) => session.readAnimationSource(path, isCurrent),
    undo: () => undo(),
    redo: () => redo()
  })
  const {
    playingAnimationIds,
    animateTime,
    animateLength,
    animatePoseTool,
    posedBoneNames,
    stopViewerAnimation,
    startAnimateTransport,
    stopAnimateTransport,
    stopSelectedAnimation,
    reloadViewerAnimations,
    preloadAnimationData,
    applyAnimationDocument,
    maybeApplyInitialAnimateMode,
    captureAnimationPoses,
    undoAnimation,
    redoAnimation,
    flushScrubSeekRaf,
    toggleAnimatePlayback,
    invalidateAnimationRequests,
    clearModelReadyReloadTimer,
    resetInitialAnimateApplied
  } = animation
  const {
    selectedKeyframeTime,
    selectedKeyframeChannel,
    selectedAnimationMarker,
    resolvedAnimateDuration,
    activeAnimateClip,
    animatePlaying
  } = animation
  const {
    addAnimateKeyframeAtTime,
    onAnimateSeek,
    clearSelectedKeyframe,
    navigateAnimateKeyframe,
    onAnimateRemoveMarker
  } = animation.timeline

  // ── Live geometry for the viewport ────────────────────────────────────

  const previewGeometryOverride = ref<GeometryEntry | null>(null)

  const editablePreview = createEditableGeometryPreview()
  function buildEditableGeometry(changes?: readonly GeometryChange[]): GeometryEntry | null {
    const geometry = activeGeometry()
    return geometry ? editablePreview.build(plainGeometry(geometry), changes, geometry) : null
  }

  let previewFrame: number | null = null
  const pendingPreviewChanges = new Map<string, GeometryChange>()
  function cancelPreviewFrame() {
    if (previewFrame !== null) cancelAnimationFrame(previewFrame)
    previewFrame = null
    pendingPreviewChanges.clear()
  }
  function syncPreviewGeometry() {
    cancelPreviewFrame()
    previewGeometryOverride[1](buildEditableGeometry())
  }

  // ── Document session ──────────────────────────────────────────────────

  const session = useModelEditSession({
    props,
    document,
    loading,
    connectedAnimationPaths,
    modelResource,
    activeGeometryPath: sharedActiveGeometryPath,
    selectedAnimation,
    animationDocument,
    activeAnimationPath,
    animationIds,
    animateStatus,
    texturePath,
    texturePaths,
    sidePanel: sidePanel[0],
    captureSelection,
    restoreSelection,
    seedSelectionFromGeometry,
    clearOutlinerVisibility,
    lockedElements,
    stopAnimateTransport,
    syncPreviewGeometry: () => syncPreviewGeometry(),
    reloadPreview: () => {
      void previewRef[0]()?.reload()
    },
    reloadViewerAnimations,
    emitState: () => emitState(),
    emitError: message => emit('error', message),
    maybeApplyInitialAnimateMode,
    preloadAnimationData,
    applyPreviewChange,
    persistViewState: persistModelViewState,
    invalidateAnimationRequests,
    getAnimatePlaying: () => animatePlaying(),
    getActiveGeometryIdentifier: () => activeGeometry()?.description.identifier
  })

  const {
    error,
    status,
    assetError,
    seedGroupedGeometries,
    attachableContext,
    selectedSeedGeometryId,
    restoreResourceState,
    loadDocument,
    initDocument,
    resolveTexturesForActiveGeometry,
    beginGesture,
    endGesture,
    mutate,
    mutateMetadata,
    publish,
    undo,
    redo
  } = session

  async function retryLinkedAssets() {
    await resolveTexturesForActiveGeometry()
    if (!assetError[0]()) await preloadAnimationData()
  }

  function switchSeedGeometry(geometryId: string) {
    return session.switchSeedGeometry(geometryId)
  }

  /** Skip the texturePath→updateUvTexture watch when we upgrade to a concrete path mid-load. */
  let suppressUvTextureWatch = false

  /** All bones, to look through and not to change. */
  const plainBones = () => plainGeometry(bones())
  const unsupportedPolyMesh = computed(() =>
    plainBones().some(bone => Boolean(bone.extras?.poly_mesh || bone.extras?.texture_meshes))
  )
  /** The material instances faces name that the stage cannot draw, so they show another texture. */
  const missingMaterialInstances = computed(() => {
    const drawn = previewRef[0]()?.drawnMaterialInstances?.()
    if (!drawn) return []
    const named = plainBones().flatMap(bone =>
      bone.cubes.flatMap(cube =>
        isFaceUv(cube.uv)
          ? Object.values(cube.uv).flatMap(face => face?.material_instance || [])
          : []
      )
    )
    // The stage draws a block's `*` instance as its default.
    const draws = (name: string) => drawn.includes(name === '*' ? 'default' : name)
    return [...new Set(named)].filter(name => !draws(name)).sort()
  })
  const geometryDiagnostics = computed(() => document[0]()?.diagnostics ?? [])

  function flushPreviewChanges() {
    previewFrame = null
    const changes = [...pendingPreviewChanges.values()]
    pendingPreviewChanges.clear()
    const next = buildEditableGeometry(changes)
    if (!next) return
    previewGeometryOverride[1](next)
    void previewRef[0]()?.updateGeometry(next, changes)
  }

  function applyPreviewChange(change: GeometryChange | null) {
    const patch = change ?? { kind: 'topology' }
    const key = patch.kind === 'topology' ? 'topology' : JSON.stringify(patch)
    if (patch.kind === 'topology') pendingPreviewChanges.clear()
    if (!pendingPreviewChanges.has('topology')) pendingPreviewChanges.set(key, patch)
    if (previewFrame === null) previewFrame = requestAnimationFrame(flushPreviewChanges)
  }

  function cubePatch(kind: 'cube-geometry' | 'cube-uv' = 'cube-geometry'): GeometryChange | null {
    const bone = currentBone()
    const index = selectedCubeIndex[0]()
    if (!bone || index === null || !currentCube()) return null
    return { kind, bone: bone.name, cube: index }
  }

  function bonePatch(): GeometryChange | null {
    const bone = currentBone()
    return bone ? { kind: 'bone-transform', bone: bone.name } : null
  }

  function locatorPatch(): GeometryChange | null {
    const bone = currentBone()
    const name = selectedLocatorName[0]()
    return bone && name && currentLocator()
      ? { kind: 'locator', bone: bone.name, locator: name }
      : null
  }

  // ── Textures ──────────────────────────────────────────────────────────

  function resolveTextureFilePath(): string | null {
    const path = texturePath[0]()
    if (!path || !/(^|[\\/])textures[\\/]/i.test(path)) return null
    if (/\.(?:png|jpe?g|tga)$/i.test(path)) return path
    const stripExtension = (value: string) =>
      normalizeAssetPath(value).replace(/\.(?:png|jpe?g|tga)$/i, '')
    const concrete = texturePaths[0]().find(
      candidate => stripExtension(candidate) === stripExtension(path)
    )
    if (concrete && /\.(?:png|jpe?g|tga)$/i.test(concrete)) return concrete
    return `${path}.png`
  }

  /** Open a project file beside the studio, with an opener (`text`, `image`, `model-edit`). */
  function openFile(path: string, openerId = 'text', options?: ContributedFileOpenOptions) {
    emit('open-with', openerId, path, options)
  }

  /** Open a project file in the editor the user picked for its kind. */
  function openPath(path: string) {
    emit('open-path', path)
  }

  const uvTexture = useModelUvTexture({
    getTexturePath: () => texturePath[0](),
    texturePaths,
    setTexturePathQuietly: path => {
      suppressUvTextureWatch = true
      texturePath[1](path)
      suppressUvTextureWatch = false
    }
  })
  const {
    uvTextureUrl,
    uvTextureSize,
    uvTextureError,
    updateUvTexture,
    usePreviewTexture: adoptUvPreviewTexture,
    onUvTextureLoad,
    dispose: disposeUvTexture
  } = uvTexture

  function onPreviewTextureLoaded(asset: { path: string; url: string }) {
    adoptUvPreviewTexture(asset, props.context)
  }

  async function updateUvTextureWithContext(path: string | null) {
    await updateUvTexture(path, props.context)
    // New texture → default zoom keeps large maps readable.
    uvPxPerTexel[1](DEFAULT_UV_PX_PER_TEXEL)
  }

  // ── State broadcast ───────────────────────────────────────────────────

  function persistModelEditLayout() {
    if (document[0]()) persistModelViewState()
  }

  const footerHintBinding = runtime.footerHints(
    () => props.footerHints,
    () =>
      modelEditorFooterHints({
        tool: tool[0](),
        hasSelection: selectionKind() !== null,
        animateOpen: sidePanel[0]() === 'animate',
        hasKeyframe: selectedKeyframeTime[0]() != null
      })
  )

  function emitState() {
    const selectionKindValue3 = selectionKind()
    const sidePanelValue2 = sidePanel[0]()
    emit('state-change', {
      tool: tool[0](),
      panel: sidePanelValue2,
      outlinerCollapsed: outlinerCollapsed[0](),
      snap: snap[0](),
      hasSelection: selectionKindValue3 !== null,
      canAddToBone: currentBone() !== null,
      selectionKind: selectionKindValue3,
      selectionCount: selectionCount(),
      canPaste: modelClipboard[0]() !== null,
      texturePath: resolveTextureFilePath(),
      cameraView: cameraView[0](),
      viewport: { ...viewport[0]() },
      panels: modelPanelLayout.snapshot(),
      animate:
        sidePanelValue2 === 'animate'
          ? {
              animationIds: animationIds[0](),
              selectedAnimation: selectedAnimation[0](),
              playingIds: [...playingAnimationIds[0]()],
              playing: animatePlaying(),
              time: animateTime[0](),
              length: animateLength[0]()
            }
          : null
    })
    footerHintBinding.invalidate()
  }

  function setTool(next: ModelEditTool | 'texture' | 'animate') {
    // Panel toggles are independent from transform tools.
    if (next === 'animate' || next === 'texture') {
      const focus = next === 'animate' ? 'motion' : 'look'
      studioFocus[1](current => (current === focus ? 'model' : focus))
      return
    }

    endGesture()
    tool[1](next)
    if (next === 'move' || next === 'rotate' || next === 'scale') {
      animatePoseTool[1](next)
    }
    emitState()
  }

  // ── Locks ─────────────────────────────────────────────────────────────

  const { isElementLocked, toggleElementLock } = createModelLocks({
    get bones() {
      return bones
    },
    get lockedElements() {
      return lockedElements
    },
    get mutateMetadata() {
      return mutateMetadata
    },
    get persistModelViewState() {
      return persistModelViewState
    },
    get emitState() {
      return emitState
    }
  })

  // ── Viewport edits & outliner drag-and-drop ───────────────────────────

  const viewportEdits = useModelViewportEdits({
    sidePanel: sidePanel[0],
    tool,
    snap,
    snapStep: computed(() => viewport[0]().snapStep),
    bones,
    selectedBoneName,
    selectedBoneGroup,
    selectedCubeIndex,
    selectedCubes,
    selectedLocatorName,
    selectedFace,
    animate: {
      playing: animatePlaying,
      playingAnimationIds,
      selectedAnimation,
      animationDocument,
      animateTime,
      selectedKeyframeTime,
      selectedKeyframeChannel,
      selectedAnimationMarker,
      posedBoneNames,
      animateStatus,
      capturePoses: onlyBones => captureAnimationPoses(onlyBones),
      applyDocument: next => applyAnimationDocument(next),
      stopViewerClip: (viewer, id) => stopViewerAnimation(viewer as never, id),
      stopTransport: () => stopAnimateTransport(),
      getViewer: () => previewRef[0]()?.getViewer() ?? null,
      seek: time => onAnimateSeek(time)
    },
    isElementLocked: (bone, cube = null, locator = null) => isElementLocked(bone, cube, locator),
    selectBone,
    selectCube,
    selectLocator,
    toggleSelection,
    clearSelection,
    boneSubtree,
    selectedBoneRoots,
    snapModelValue,
    keepUvFitted: () => viewport[0]().keepUvFitted,
    emitState: () => emitState(),
    mutate,
    beginGesture,
    endGesture
  })
  const { onViewportSelect, onViewportTransform, onViewportTransformLive } = viewportEdits

  const outlinerDnd = useModelOutlinerDnd({
    bones,
    boneByName,
    activeGeometry,
    applyOutlinerSelection,
    isElementLocked: (bone, cube = null, locator = null) => isElementLocked(bone, cube, locator),
    boneDepth,
    setBoneExpanded,
    mutate
  })

  // ── Element commands ──────────────────────────────────────────────────

  const commands = useModelElementCommands({
    activeGeometry,
    currentBone,
    currentLocator,
    selectedCubes,
    selectedBoneName,
    selectedLocatorName,
    keepUvFitted: () => viewport[0]().keepUvFitted,
    lockedElements,
    animationDocument: animationDocument[0],
    animateStatus,
    mutate,
    isElementLocked,
    emitState,
    applyAnimationDocument,
    renameOutlinerKeys,
    locatorPatch,
    cubePatch,
    bonePatch
  })

  const {
    groupSelection,
    addBone,
    copySelection,
    pasteClipboard,
    duplicateSelection,
    deleteSelection,
    cutSelection,
    addCube,
    addLocator
  } = createGeometryCommands({
    // A block's new cubes are mapped as vanilla blocks are, cut from a 16×16 texture.
    prepareNewCube: (cube, bone) => {
      if (modelPreviewSeedKindForPath(props.path) === 'block')
        projectBlockUv({ cube, bone, faces: FACE_NAMES })
    },
    get boneSubtree() {
      return boneSubtree
    },
    get boneByName() {
      return boneByName
    },
    get currentBone() {
      return currentBone
    },
    get isElementLocked() {
      return isElementLocked
    },
    get mutate() {
      return mutate
    },
    get activeGeometry() {
      return activeGeometry
    },
    get setBoneExpanded() {
      return setBoneExpanded
    },
    get selectBone() {
      return selectBone
    },
    get selectCube() {
      return selectCube
    },
    get bones() {
      return bones
    },
    get selectLocator() {
      return selectLocator
    },
    get selectedLocatorName() {
      return selectedLocatorName
    },
    get selectedCubeIndex() {
      return selectedCubeIndex
    },
    get selectedCubes() {
      return selectedCubes
    },
    get selectedBoneRoots() {
      return selectedBoneRoots
    },
    get revealBone() {
      return revealBone
    },
    get setOutlinerSelection() {
      return setOutlinerSelection
    },
    get modelClipboard() {
      return modelClipboard
    },
    get animateStatus() {
      return animateStatus
    },
    get emitState() {
      return emitState
    },
    get hiddenBones() {
      return hiddenBones
    },
    get expandedBones() {
      return expandedBones
    },
    get clearSelection() {
      return clearSelection
    },
    get sidePanel() {
      return sidePanel
    },
    get selectedAnimationMarker() {
      return selectedAnimationMarker
    },
    get onAnimateRemoveMarker() {
      return onAnimateRemoveMarker
    },
    get animationDocument() {
      return animationDocument
    },
    get selectedAnimation() {
      return selectedAnimation
    },
    get selectedBoneName() {
      return selectedBoneName
    },
    get selectedKeyframeTime() {
      return selectedKeyframeTime
    },
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    get clearSelectedKeyframe() {
      return clearSelectedKeyframe
    }
  })

  // ── Keyframe clipboard (Animate mode) ─────────────────────────────────

  function keyframeCopyTarget(): { bones: string[]; time: number } | null {
    const marker = selectedAnimationMarker[0]()
    const time = selectedKeyframeTime[0]() ?? marker?.time ?? null
    if (time === null) return null
    const selectedBoneNameValue4 = selectedBoneName[0]()
    const bones = marker?.bones.length
      ? marker.bones
      : selectedBoneNameValue4
        ? [selectedBoneNameValue4]
        : []
    return bones.length > 0 ? { bones, time } : null
  }

  function copySelectedKeyframes(): boolean {
    const selectedAnimationValue5 = selectedAnimation[0]()
    const clip = selectedAnimationValue5
      ? animationDocument[0]()?.animations[selectedAnimationValue5]
      : undefined
    const target = keyframeCopyTarget()
    if (!clip || !target) return false
    const copied = copyKeyframes(clip, target.bones, target.time)
    if (!copied) return false
    keyframeClipboard[1](copied)
    animateStatus[1](
      `Copied ${Object.keys(copied).length === 1 ? Object.keys(copied)[0] : `${Object.keys(copied).length} bones`} at ${target.time.toFixed(2)}s`
    )
    return true
  }

  /** Paste copied keyframes at the playhead; one copied bone lands on the selected bone. */
  function pasteKeyframesAtPlayhead(): boolean {
    const doc = animationDocument[0]()
    const id = selectedAnimation[0]()
    const clip = id ? doc?.animations[id] : undefined
    const copied = keyframeClipboard[0]()
    if (!doc || !id || !clip || !copied) return false
    const time = Math.round(animateTime[0]() * 100) / 100
    const selectedBoneNameValue6 = selectedBoneName[0]()
    const lockedBones = [...new Set([...Object.keys(copied), selectedBoneNameValue6 ?? ''])].filter(
      bone => bone && isElementLocked(bone)
    )
    const next = pasteKeyframes(clip, copied, time, { target: selectedBoneNameValue6, lockedBones })
    applyAnimationDocument({ ...doc, animations: { ...doc.animations, [id]: next } })
    selectedKeyframeTime[1](time)
    onAnimateSeek(time)
    emitState()
    return true
  }

  // ── Graph editor ──────────────────────────────────────────────────────

  const {
    graphSamples,
    graphKeys,
    setTimelineView,
    selectGraphKey,
    commitGraphKey,
    commitGraphInterpolation,
    commitGraphHandle,
    commitGraphLinked
  } = createModelGraphEdits({
    get selectedBoneName() {
      return selectedBoneName
    },
    get activeAnimateClip() {
      return activeAnimateClip
    },
    get selectedKeyframeChannel() {
      return selectedKeyframeChannel
    },
    get selectedAnimation() {
      return selectedAnimation
    },
    get previewRef() {
      return previewRef
    },
    get timelineView() {
      return timelineView
    },
    get sidePanel() {
      return sidePanel
    },
    get resolvedAnimateDuration() {
      return resolvedAnimateDuration
    },
    get animationDocument() {
      return animationDocument
    },
    get persistModelViewState() {
      return persistModelViewState
    },
    get isElementLocked() {
      return isElementLocked
    },
    get animateStatus() {
      return animateStatus
    },
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    get emitState() {
      return emitState
    },
    get selectedAnimationMarker() {
      return selectedAnimationMarker
    },
    get animation() {
      return animation
    }
  })

  /** Select cubes in the active geometry. */
  function selectAllCubes() {
    const refs: OutlinerElementRef[] = plainBones().flatMap(bone =>
      bone.cubes.map((_, index) => ({ kind: 'cube' as const, bone: bone.name, index }))
    )
    if (refs.length === 0) return
    setOutlinerSelection(refs, refs[0]!)
  }

  /**
   * Arrow-key nudge relative to the current view: Left/Right follow the
   * screen's horizontal axis, Up/Down its vertical axis. Steps use the snap
   * increment; Shift moves ten steps.
   */
  function nudgeSelection(direction: 'left' | 'right' | 'up' | 'down', large: boolean) {
    const selectionTarget = editSelection()
    if (!selectionTarget) return
    const axes = screenAlignedAxes(cameraQuaternion[0]())
    const screen = direction === 'left' || direction === 'right' ? axes.right : axes.up
    const sign = (direction === 'left' || direction === 'down' ? -1 : 1) * screen.sign
    const step = viewport[0]().snapStep * (large ? 10 : 1)
    const position: [number, number, number] = [0, 0, 0]
    position[screen.axis] = sign * step
    onViewportTransform({
      selection: selectionTarget,
      mode: 'move',
      position,
      rotation: [0, 0, 0],
      scale: [1, 1, 1]
    })
  }

  function hideSelection() {
    const currentBoneValue7 = currentBone()
    const names =
      selectedCubeIndex[0]() !== null || selectedLocatorName[0]()
        ? currentBoneValue7
          ? [currentBoneValue7.name]
          : []
        : selectedBoneGroup[0]()
    if (names.length === 0) return
    const hide = names.some(name => isBoneVisible(name))
    hiddenBones[1]({
      ...hiddenBones[0](),
      ...Object.fromEntries(names.map(name => [name, hide]))
    })
    persistModelViewState()
  }

  function toggleProjection() {
    updateViewport({
      projection: viewport[0]().projection === 'perspective' ? 'orthographic' : 'perspective'
    })
  }

  function frameAll() {
    previewRef[0]()?.getViewer()?.setCameraView(cameraView[0]())
  }

  function validateRename(target: OutlinerElementRef, name: string): string | null {
    if (!/^\S+$/.test(name)) return 'Names cannot contain spaces.'
    const boneByNameValue8 = boneByName()
    if (target.kind === 'bone') {
      if (name !== target.bone && boneByNameValue8.has(name))
        return `A bone named “${name}” already exists.`
      return null
    }
    if (
      target.kind === 'locator' &&
      name !== target.name &&
      boneByNameValue8.get(target.bone)?.locators?.[name]
    ) {
      return `This bone already has a locator named “${name}”.`
    }
    return null
  }

  function renameElement(target: OutlinerElementRef, name: string) {
    if (validateRename(target, name)) return
    const bone = boneByName().get(target.bone)
    if (!bone) return
    if (target.kind === 'bone') {
      selectBone(bone)
      commands.renameBone(name)
    } else if (target.kind === 'locator') {
      selectLocator(bone, target.name)
      commands.renameLocator(name)
    }
  }

  function selectBoneByName(name: string) {
    const bone = boneByName().get(name)
    if (!bone) return
    revealBone(name)
    selectBone(bone)
  }

  // ── UV editing ────────────────────────────────────────────────────────

  let indexRetryTimer: ReturnType<typeof setTimeout> | null = null
  const textureWidth = computed(
    () => activeGeometry()?.description.texture_width ?? uvTextureSize[0]()?.width ?? 16
  )
  const textureHeight = computed(
    () => activeGeometry()?.description.texture_height ?? uvTextureSize[0]()?.height ?? 16
  )

  const uvEdits = useModelUvEdit({
    document,
    activeGeometry,
    selectedGeometryIndex,
    currentBone,
    currentCube,
    currentElementLocked,
    selectedCubes,
    isElementLocked: (bone, cube) => isElementLocked(bone, cube),
    selectedFace,
    textureWidth,
    textureHeight,
    uvPxPerTexel,
    getViewport: () => modelTexturePanelRef[0]()?.viewportRef ?? null,
    emitState: () => emitState(),
    mutate,
    cubePatch: kind => cubePatch(kind),
    beginGesture,
    endGesture,
    publish
  })
  const { scrollUvSelectionIntoView } = uvEdits

  // ── Outliner model ────────────────────────────────────────────────────

  const outlinerModel = computed<ModelOutlinerTreeModel>(() => ({
    document: document[0]()!,
    seedGroupedGeometries: seedGroupedGeometries[0]().map(entry => ({
      geometryId: entry.geometryId
    })),
    selectedSeedGeometryId: selectedSeedGeometryId[0](),
    selectedGeometryIndex: selectedGeometryIndex[0](),
    bones: plainBones(),
    expandedBones: expandedBones[0](),
    selectedBoneName: selectedBoneName[0](),
    selectedBoneGroup: selectedBoneGroup[0](),
    selectedCubes: selectedCubes().map(entry => ({ bone: entry.bone.name, index: entry.index })),
    selectedLocatorName: selectedLocatorName[0](),
    outlinerDropHint: outlinerDnd.outlinerDropHint[0](),
    canPaste: modelClipboard[0]() !== null,
    actions: {
      switchSeedGeometry,
      selectGeometry: value => {
        selectedGeometryIndex[1](value)
      },
      setSelection: setOutlinerSelection,
      startOutlinerDrag: outlinerDnd.startOutlinerDrag,
      clearOutlinerDropHint: outlinerDnd.clearOutlinerDropHint,
      onOutlinerDragEnd: outlinerDnd.onOutlinerDragEnd,
      onBoneDragOver: outlinerDnd.onBoneDragOver,
      onBoneDrop: outlinerDnd.onBoneDrop,
      onCubeDragOver: outlinerDnd.onCubeDragOver,
      onCubeDrop: outlinerDnd.onCubeDrop,
      onLocatorDragOver: outlinerDnd.onLocatorDragOver,
      onLocatorDrop: outlinerDnd.onLocatorDrop,
      toggleBoneExpanded,
      setBoneExpanded,
      setAllBonesExpanded,
      isBoneVisible,
      toggleBoneVisibility,
      showAllBones: setAllBonesVisible,
      isElementLocked,
      toggleElementLock,
      rename: renameElement,
      addBone,
      addCube,
      addLocator,
      duplicate: duplicateSelection,
      copy: () => {
        copySelection()
      },
      cut: () => {
        cutSelection()
      },
      paste: () => {
        pasteClipboard()
      },
      deleteSelection,
      groupSelection,
      focusSelection: () => previewRef[0]()?.focusSelection()
    }
  }))

  // ── Viewport HUD ──────────────────────────────────────────────────────

  /** Outlined but gizmo-less multi-selection members. */
  const editExtraSelections = computed(() => {
    if (sidePanel[0]() === 'animate') return []
    if (selectedCubeIndex[0]() !== null) {
      return selectedCubes()
        .slice(1)
        .map(entry => ({ bone: entry.bone.name, cube: entry.index }))
    }
    if (!selectedLocatorName[0]()) {
      return selectedBoneGroup[0]()
        .filter(name => name !== selectedBoneName[0]())
        .map(name => ({ bone: name, cube: null }))
    }
    return []
  })

  function elementLabel(target: { bone: string; cube: number | null; locator?: string | null }) {
    if (target.locator) return `${target.bone} › ${target.locator}`
    return target.cube === null ? target.bone : `${target.bone} › cube ${target.cube + 1}`
  }

  const hoverLabel = computed(() => {
    const hovered = hoveredElement[0]()
    return hovered ? elementLabel(hovered) : null
  })
  const selectionLabel = computed(() => {
    const count = selectionCount()
    if (count <= 1) return null
    return `${count} ${selectedCubeIndex[0]() !== null ? 'cubes' : 'bones'} selected`
  })
  const viewportStats = computed(() => {
    const bonesValue9 = plainBones()
    const cubes = bonesValue9.reduce((sum, bone) => sum + bone.cubes.length, 0)
    const description = activeGeometry()?.description
    const size =
      description?.texture_width && description.texture_height
        ? ` · ${description.texture_width}×${description.texture_height}`
        : ''
    return `${bonesValue9.length} bones · ${cubes} cubes${size}`
  })

  function onViewportHover(hit: ModelViewerHit | null) {
    hoveredElement[1](hit ? { bone: hit.bone, cube: hit.cube, locator: hit.locator ?? null } : null)
  }

  function onCameraChange(state: ModelViewerCameraState) {
    cameraQuaternion[1](state.quaternion)
    const viewportValue10 = viewport[0]()
    if (state.projection !== viewportValue10.projection) {
      viewport[1]({ ...viewportValue10, projection: state.projection })
    }
  }

  // ── Watchers ──────────────────────────────────────────────────────────

  createEffect(
    () => props.context?.revision?.(),
    () =>
      untrack(() => {
        const documentValue11 = document[0]()
        if (documentValue11 && texturePaths[0]().length === 0) {
          void resolveTexturesForActiveGeometry()
        }
        if (documentValue11 && !animationDocument[0]()) {
          void preloadAnimationData()
        }
        // Retry failed seed-to-geometry discovery after the Rust index changes,
        // without replacing a successfully loaded or dirty editing session.
        if (documentValue11 || !(error[0]() || session.missingAssets[0]().length)) return
        if (indexRetryTimer) clearTimeout(indexRetryTimer)
        indexRetryTimer = setTimeout(() => {
          indexRetryTimer = null
          void loadDocument()
        }, 200)
      }),
    { defer: true }
  )
  createEffect(
    () => props.path,
    (next, previous) =>
      untrack(() => {
        if (next === previous) return
        if (previous && document[0]()) {
          // Persist UI/document state under the path we are leaving.
          persistModelViewState()
        }
        resetInitialAnimateApplied()
        void initDocument()
      }),
    { defer: true }
  )
  createEffect(
    () => texturePath[0](),
    path =>
      untrack(() => {
        if (suppressUvTextureWatch) return
        void updateUvTextureWithContext(path)
      }),
    { defer: true }
  )
  createEffect(
    () =>
      [
        selectedBoneName[0](),
        selectedCubeIndex[0](),
        selectedLocatorName[0](),
        selectedFace[0]()
      ] as const,
    () =>
      untrack(() => {
        if (!selectedBoneName[0]()) return
        // The outliner reveals its own rows; the UV workspace may settle after mount.
        void nextTick(() =>
          requestAnimationFrame(() =>
            scrollUvSelectionIntoView(modelTexturePanelRef[0]()?.viewportRef ?? null)
          )
        )
      }),
    { defer: true }
  )
  createEffect(
    () => selectedGeometryIndex[0](),
    index =>
      untrack(() => {
        if (restoringSelection[0]()) {
          void resolveTexturesForActiveGeometry()
          return
        }
        seedSelectionFromGeometry(index)
        syncPreviewGeometry()
        void resolveTexturesForActiveGeometry()
      }),
    { defer: true }
  )
  createEffect(
    () => [
      tool[0](),
      sidePanel[0](),
      modelResource()?.history.undoSize,
      modelResource()?.history.redoSize
    ],
    () => untrack(emitState),
    { defer: true }
  )
  createEffect(
    () => modelClipboard[0](),
    () => untrack(() => emitState()),
    { defer: true }
  )

  // ── Keyboard (keys that are not rebindable actions) ───────────────────

  function onEditorKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || !runtime.isShown()) return
    if (isUiInputTarget(event.target) || isContentEditableTarget(event.target)) return
    const modifier = event.metaKey || event.ctrlKey
    if (modifier && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      if (event.shiftKey) void studioRedo()
      else void studioUndo()
      return
    }
    if (modifier && event.key.toLowerCase() === 'y') {
      event.preventDefault()
      void studioRedo()
      return
    }
    if (modifier || event.altKey) return
    const arrow =
      event.key === 'ArrowLeft'
        ? 'left'
        : event.key === 'ArrowRight'
          ? 'right'
          : event.key === 'ArrowUp'
            ? 'up'
            : event.key === 'ArrowDown'
              ? 'down'
              : null
    const sidePanelValue12 = sidePanel[0]()
    if (arrow) {
      if (sidePanelValue12 === 'animate') {
        if (arrow !== 'left' && arrow !== 'right') return
        event.preventDefault()
        navigateAnimateKeyframe(arrow === 'left' ? 'previous' : 'next')
        return
      }
      if (!editSelection()) return
      event.preventDefault()
      nudgeSelection(arrow, event.shiftKey)
      return
    }
    if (event.key === 'Backspace') {
      // Delete is a rebindable action; Backspace mirrors it for laptop keyboards.
      event.preventDefault()
      deleteSelection()
      return
    }
    if (event.key === 'Escape') {
      // Escape that closes a menu or dialog must not also change the tool.
      if (
        (event.target as Element | null)?.closest?.(
          '[role="menu"], [role="dialog"], [data-dismissable-layer]'
        )
      )
        return
      if (sidePanelValue12 === 'animate' && selectedKeyframeTime[0]() != null) {
        clearSelectedKeyframe()
        return
      }
      if (selectionCount() > 1 || tool[0]() === 'select') {
        clearSelection()
        return
      }
      setTool('select')
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────

  onMounted(() =>
    untrack(() => {
      window.addEventListener('keydown', onEditorKeydown)
      void initDocument()
    })
  )
  let textureUnsubscribe: (() => void) | null = null

  // The viewer stands still while hidden, so there is no time to read from it.
  createEffect(
    runtime.isShown,
    isShown => {
      if (!isShown) stopAnimateTransport()
      else if (untrack(playingAnimationIds[0]).length) startAnimateTransport()
    },
    { defer: true }
  )

  onBeforeUnmount(() => {
    cancelPreviewFrame()
    session.dispose()
    if (indexRetryTimer) clearTimeout(indexRetryTimer)
    stopAnimateTransport()
    const viewer = previewRef[0]()?.getViewer() ?? null
    stopViewerAnimation(viewer)
    flushScrubSeekRaf()
    clearModelReadyReloadTimer()
    window.removeEventListener('keydown', onEditorKeydown)
    disposeUvTexture()
    if (textureUnsubscribe) textureUnsubscribe()
  })

  createEffect(
    () => texturePath[0](),
    path =>
      untrack(() => {
        emitState()
        textureUnsubscribe?.()
        textureUnsubscribe = null
        if (!path) return
        const store = props.context?.assetStore
        if (store) {
          textureUnsubscribe = store.subscribeAsset([path], () => {
            void updateUvTextureWithContext(path)
          })
        }
      }),
    { defer: true }
  )

  // Logic edits the entity's controller files and the brush its texture, so
  // undo there steps through those writes; elsewhere through the geometry's.
  const editingFiles = () => studioFocus[0]() === 'behaviour' || !!previewRef[0]()?.brush()
  const files = () => previewRef[0]()
  const canUndo = () =>
    editingFiles()
      ? (files()?.canUndoFileEdit() ?? false)
      : (modelResource()?.history.undoSize ?? 0) > 0
  const canRedo = () =>
    editingFiles()
      ? (files()?.canRedoFileEdit() ?? false)
      : (modelResource()?.history.redoSize ?? 0) > 0
  function studioUndo() {
    if (sidePanel[0]() === 'animate') return undoAnimation()
    if (editingFiles()) return files()?.undoFileEdit()
    return undo()
  }
  function studioRedo() {
    if (sidePanel[0]() === 'animate') return redoAnimation()
    if (editingFiles()) return files()?.redoFileEdit()
    return redo()
  }
  const animating = () => sidePanel[0]() === 'animate'
  const canEditSelection = () =>
    animating() ? keyframeCopyTarget() !== null : selectionKind() !== null

  const exposed = {
    panels: modelPanelLayout,
    /** What Parts has the artist on: the model, its look, motion or behaviour. */
    studioFocus,
    capabilities: {
      model: {
        setTool,
        setSnap,
        focusSelection: () => previewRef[0]()?.focusSelection(),
        frameAll,
        setCameraView,
        toggleProjection,
        updateViewport,
        toggleAnimatePlayback: () => toggleAnimatePlayback(),
        stopAnimatePlayback: stopSelectedAnimation,
        addAnimateKeyframe: () =>
          addAnimateKeyframeAtTime(selectedKeyframeTime[0]() ?? animateTime[0]()),
        addBone: () => addBone(false),
        addChildBone: () => addBone(true),
        addCube,
        addLocator,
        duplicateSelection,
        groupSelection,
        hideSelection,
        showAllBones: setAllBonesVisible,
        focusOutlinerFilter: () => outlinerTreeRef[0]()?.focusFilter(),
        deleteSelection
      }
    },
    beforeClose: session.beforeClose,
    reload: loadDocument,
    flush: session.flush,
    hasPendingEdits: session.hasPendingEdits,
    undo: studioUndo,
    redo: studioRedo,
    canUndo,
    canRedo,
    copySelection: () => (animating() ? copySelectedKeyframes() : copySelection()),
    cutSelection: () => {
      if (!animating()) return cutSelection()
      if (!copySelectedKeyframes()) return false
      deleteSelection()
      return true
    },
    pasteClipboard: () => (animating() ? pasteKeyframesAtPlayhead() : pasteClipboard()),
    canCopySelection: canEditSelection,
    canCutSelection: canEditSelection,
    canPasteClipboard: () =>
      animating() ? keyframeClipboard[0]() !== null : modelClipboard[0]() !== null,
    selectAll: selectAllCubes
  }

  return {
    modelIssueError,
    modelSourceConflict,
    resolveModelSourceConflict,
    animationTimeline: animation.timeline,
    animationClips: animation.clips,
    animationPlayback: animation.playback,
    onPreviewModelReady: animation.onPreviewModelReady,
    ...uvEdits,
    ...commands,
    /** The texture size the UVs measure, and the image's own size once loaded. */
    textureWidth,
    textureHeight,
    uvTextureSize,
    document,
    loading,
    error,
    status,
    assetError,
    retryLinkedAssets,
    /** The entity draws no geometry yet: Model Studio offers to set one up. */
    missingGeometry: session.missingGeometry,
    missingAssets: session.missingAssets,
    /** Edit the geometry the studio just gave the entity. */
    useGeometry: (geometryPath: string, geometryId: string) =>
      session.useGeometry(geometryPath, geometryId),
    texturePath,
    texturePaths,
    previewRef,
    modelTexturePanelRef,
    outlinerTreeRef,
    uvPxPerTexel,
    selectedCubeIndex,
    selectedLocatorName,
    selectionCount,
    tool,
    setTool,
    snap,
    setSnap,
    viewport,
    updateViewport,
    cameraView,
    setCameraView,
    toggleProjection,
    frameAll,
    cameraQuaternion,
    hoverLabel,
    selectionLabel,
    viewportStats,
    onViewportHover,
    onCameraChange,
    editExtraSelections,
    selectedFace,
    bones,
    activeGeometry,
    currentBone,
    currentCube,
    currentLocator,
    currentElementLocked,
    editSelection,
    viewportEditTool,
    hiddenBoneNames,
    modelPanelLayout,
    studioFocus,
    sidePanel,
    previewGeometryOverride,
    attachableContext,
    UV_PX_PER_TEXEL_MIN,
    UV_PX_PER_TEXEL_MAX,
    UV_SNAP_STEPS,
    unsupportedPolyMesh,
    missingMaterialInstances,
    geometryDiagnostics,
    resolveTextureFilePath,
    openFile,
    openPath,
    uvTextureUrl,
    uvTextureError,
    onUvTextureLoad,
    onPreviewTextureLoaded,
    onViewportSelect,
    onViewportTransform,
    onViewportTransformLive,
    outlinerModel,
    beginGesture,
    endGesture,
    timelineView,
    setTimelineView,
    graph: {
      get duration() {
        return resolvedAnimateDuration()
      },
      get currentTime() {
        return animation.playback.timelinePlayhead
      },
      get bone() {
        return selectedBoneName[0]()
      },
      get clipId() {
        return selectedAnimation[0]()
      },
      get status() {
        return animateStatus[0]()
      },
      get channel() {
        return selectedKeyframeChannel[0]()
      },
      get keys() {
        return graphKeys()
      },
      get samples() {
        return graphSamples[0]()
      },
      get selectedTime() {
        return selectedKeyframeTime[0]()
      },
      get locked() {
        return currentElementLocked()
      },
      seek: onAnimateSeek,
      selectKey: selectGraphKey,
      setChannel: (channel: ReturnType<(typeof selectedKeyframeChannel)[0]>) => {
        selectedKeyframeChannel[1](channel)
      },
      commitKey: commitGraphKey,
      interpolate: commitGraphInterpolation,
      commitHandle: commitGraphHandle,
      linkHandles: commitGraphLinked
    },
    exposed
  }
}

export type ModelEditPanelView = ReturnType<typeof useModelEditPanel>

export type ModelAnimationGraph = ModelEditPanelView['graph']

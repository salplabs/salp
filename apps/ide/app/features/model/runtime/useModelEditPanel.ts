import { plainGeometry } from './geometryDraft'
import type { ContributedFileOpenOptions } from '@salplabs/ide-core'
import { viewAssetListener } from '~/shared/preview/assetListener'
import { whenSettled } from '~/runtime/settled'
import {
  createMemo,
  onCleanup,
  onSettled,
  createSignal,
  createEffect,
  untrack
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

import type { ModelEditPanelCallbacks, ModelEditPanelProps } from './controllerTypes'

export type {
  ModelEditPanelCallbacks,
  ModelEditPanelInput,
  ModelEditPanelProps,
  ModelEditPanelState
} from './controllerTypes'

export function useModelEditPanel(
  props: ModelEditPanelProps,
  callbacks: () => ModelEditPanelCallbacks | undefined,
  runtime: ModelRuntime
) {
  const {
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
    writeModelViewState,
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

  const [connectedAnimationPaths, setConnectedAnimationPaths] = createSignal<string[]>([])
  const modelResourceValue1 = modelResource()
  const [sharedActiveGeometryPath, setSharedActiveGeometryPath] = createSignal<string | null>(
    modelResourceValue1?.value.value?.geometryPath ?? null
  )
  const [animationDocument, setAnimationDocument] = createSignal<AnimationDocument | null>(null)
  const [activeAnimationPath, setActiveAnimationPath] = createSignal<string | null>(
    modelResourceValue1?.value.value?.animationPath ?? props.animationPath ?? null
  )
  const [animationIds, setAnimationIds] = createSignal<string[]>([])
  const [selectedAnimation, setSelectedAnimation] = createSignal<string | null>(
    typeof storedModelView.selectedAnimation === 'string' ? storedModelView.selectedAnimation : null
  )
  const [animateStatus, setAnimateStatus] = createSignal<string | null>(null)
  const animation = useModelAnimationBinding({
    props,
    storedModelView,
    modelResource,
    document,
    loading,
    sidePanel,
    setSidePanel,
    tool,
    writeTool,
    bones,
    selectedBoneName,
    setSelectedBoneName,
    setSelectedBoneGroup,
    setSelectedCubeIndex,
    setSelectedLocatorName,
    currentElementLocked,
    selectBoneByName,
    activeGeometry,
    connectedAnimationPaths,
    setConnectedAnimationPaths,
    animationDocument,
    setAnimationDocument,
    activeAnimationPath,
    setActiveAnimationPath,
    animationIds,
    setAnimationIds,
    selectedAnimation,
    setSelectedAnimation,
    animateStatus,
    setAnimateStatus,
    persistModelEditLayout: () => persistModelEditLayout(),
    emitState: () => emitState(),
    getPreviewPanel: () => previewRef(),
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
    setPlayingAnimationIds,
    animateTime,
    setAnimateTime,
    animateLength,
    setAnimatePoseTool,
    posedBoneNames,
    setPosedBoneNames,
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
    setSelectedKeyframeTime,
    selectedKeyframeChannel,
    setSelectedKeyframeChannel,
    selectedAnimationMarker,
    setSelectedAnimationMarker,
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

  const [previewGeometryOverride, setPreviewGeometryOverride] = createSignal<GeometryEntry | null>(
    null
  )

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
    setPreviewGeometryOverride(buildEditableGeometry())
  }

  // ── Document session ──────────────────────────────────────────────────

  const session = useModelEditSession({
    props,
    document,
    setDocument,
    loading,
    setLoading,
    connectedAnimationPaths,
    setConnectedAnimationPaths,
    modelResource,
    activeGeometryPath: sharedActiveGeometryPath,
    setActiveGeometryPath: setSharedActiveGeometryPath,
    selectedAnimation,
    setSelectedAnimation,
    animationDocument,
    setAnimationDocument,
    activeAnimationPath,
    setActiveAnimationPath,
    setAnimationIds,
    setAnimateStatus,
    texturePath,
    setTexturePath,
    texturePaths,
    setTexturePaths,
    sidePanel,
    captureSelection,
    restoreSelection,
    seedSelectionFromGeometry,
    clearOutlinerVisibility,
    lockedElements,
    setLockedElements,
    stopAnimateTransport,
    syncPreviewGeometry: () => syncPreviewGeometry(),
    reloadPreview: () => {
      void previewRef()?.reload()
    },
    reloadViewerAnimations,
    emitState: () => emitState(),
    emitError: message => callbacks()?.onError?.(message),
    maybeApplyInitialAnimateMode,
    preloadAnimationData,
    applyPreviewChange,
    persistViewState: writeModelViewState,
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
    if (!assetError()) await preloadAnimationData()
  }

  function switchSeedGeometry(geometryId: string) {
    return session.switchSeedGeometry(geometryId)
  }

  /** Skip the texturePath→updateUvTexture watch when we upgrade to a concrete path mid-load. */
  let suppressUvTextureWatch = false

  /** All bones, to look through and not to change. */
  const plainBones = () => plainGeometry(bones())
  const unsupportedPolyMesh = createMemo(() =>
    plainBones().some(bone => Boolean(bone.extras?.poly_mesh || bone.extras?.texture_meshes))
  )
  /** The material instances faces name that the stage cannot draw, so they show another texture. */
  const missingMaterialInstances = createMemo(() => {
    const drawn = previewRef()?.drawnMaterialInstances?.()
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
  const geometryDiagnostics = createMemo(() => document()?.diagnostics ?? [])

  function flushPreviewChanges() {
    previewFrame = null
    const changes = [...pendingPreviewChanges.values()]
    pendingPreviewChanges.clear()
    const next = buildEditableGeometry(changes)
    if (!next) return
    setPreviewGeometryOverride(next)
    void previewRef()?.updateGeometry(next, changes)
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
    const index = selectedCubeIndex()
    if (!bone || index === null || !currentCube()) return null
    return { kind, bone: bone.name, cube: index }
  }

  function bonePatch(): GeometryChange | null {
    const bone = currentBone()
    return bone ? { kind: 'bone-transform', bone: bone.name } : null
  }

  function locatorPatch(): GeometryChange | null {
    const bone = currentBone()
    const name = selectedLocatorName()
    return bone && name && currentLocator()
      ? { kind: 'locator', bone: bone.name, locator: name }
      : null
  }

  // ── Textures ──────────────────────────────────────────────────────────

  function resolveTextureFilePath(): string | null {
    const path = texturePath()
    if (!path || !/(^|[\\/])textures[\\/]/i.test(path)) return null
    if (/\.(?:png|jpe?g|tga)$/i.test(path)) return path
    const stripExtension = (value: string) =>
      normalizeAssetPath(value).replace(/\.(?:png|jpe?g|tga)$/i, '')
    const concrete = texturePaths().find(
      candidate => stripExtension(candidate) === stripExtension(path)
    )
    if (concrete && /\.(?:png|jpe?g|tga)$/i.test(concrete)) return concrete
    return `${path}.png`
  }

  /** Open a project file beside the studio, with an opener (`text`, `image`, `model-edit`). */
  function openFile(path: string, openerId = 'text', options?: ContributedFileOpenOptions) {
    callbacks()?.onOpenWith?.(openerId, path, options)
  }

  /** Open a project file in the editor the user picked for its kind. */
  function openPath(path: string) {
    callbacks()?.onOpenPath?.(path)
  }

  const uvTexture = useModelUvTexture({
    getTexturePath: () => texturePath(),
    texturePaths,
    setTexturePaths,
    setTexturePathQuietly: path => {
      suppressUvTextureWatch = true
      setTexturePath(path)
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
    setUvPxPerTexel(DEFAULT_UV_PX_PER_TEXEL)
  }

  // ── State broadcast ───────────────────────────────────────────────────

  function persistModelEditLayout() {
    if (document()) persistModelViewState()
  }

  const footerHintBinding = runtime.footerHints(
    () => props.footerHints,
    () =>
      modelEditorFooterHints({
        tool: tool(),
        hasSelection: selectionKind() !== null,
        animateOpen: sidePanel() === 'animate',
        hasKeyframe: selectedKeyframeTime() != null
      })
  )

  let isReporting = false
  /** Reports the state after the flush, when everything the command set can be read. */
  function emitState() {
    if (isReporting) return
    isReporting = true
    void whenSettled(
      () => {
        isReporting = false
        reportState()
      },
      { owner: null }
    )
  }

  function reportState() {
    const selectionKindValue3 = selectionKind()
    const sidePanelValue2 = sidePanel()
    callbacks()?.onStateChange?.({
      tool: tool(),
      panel: sidePanelValue2,
      outlinerCollapsed: outlinerCollapsed(),
      snap: snap(),
      hasSelection: selectionKindValue3 !== null,
      canAddToBone: currentBone() !== null,
      selectionKind: selectionKindValue3,
      selectionCount: selectionCount(),
      canPaste: modelClipboard() !== null,
      texturePath: resolveTextureFilePath(),
      cameraView: cameraView(),
      viewport: { ...viewport() },
      animate:
        sidePanelValue2 === 'animate'
          ? {
              animationIds: animationIds(),
              selectedAnimation: selectedAnimation(),
              playingIds: [...playingAnimationIds()],
              playing: animatePlaying(),
              time: animateTime(),
              length: animateLength()
            }
          : null
    })
    footerHintBinding.invalidate()
  }

  function setTool(next: ModelEditTool | 'texture' | 'animate') {
    // Panel toggles are independent from transform tools.
    if (next === 'animate' || next === 'texture') {
      const focus = next === 'animate' ? 'motion' : 'look'
      setStudioFocus(current => (current === focus ? 'model' : focus))
      return
    }

    endGesture()
    writeTool(next)
    if (next === 'move' || next === 'rotate' || next === 'scale') {
      setAnimatePoseTool(next)
    }
    emitState()
  }

  // ── Locks ─────────────────────────────────────────────────────────────

  const { isElementLocked, toggleElementLock } = createModelLocks({
    get bones() {
      return bones
    },
    lockedElements,
    setLockedElements,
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
    sidePanel,
    tool,
    writeTool,
    snap,
    snapStep: createMemo(() => viewport().snapStep),
    bones,
    setSelectedBoneName,
    selectedBoneGroup,
    setSelectedCubeIndex,
    selectedCubes,
    setSelectedLocatorName,
    setSelectedFace,
    animate: {
      playing: animatePlaying,
      playingAnimationIds,
      setPlayingAnimationIds,
      selectedAnimation,
      animationDocument,
      animateTime,
      setAnimateTime,
      selectedKeyframeTime,
      setSelectedKeyframeTime,
      setSelectedKeyframeChannel,
      setSelectedAnimationMarker,
      posedBoneNames,
      setPosedBoneNames,
      setAnimateStatus,
      capturePoses: onlyBones => captureAnimationPoses(onlyBones),
      applyDocument: next => applyAnimationDocument(next),
      stopViewerClip: (viewer, id) => stopViewerAnimation(viewer as never, id),
      stopTransport: () => stopAnimateTransport(),
      getViewer: () => previewRef()?.getViewer() ?? null,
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
    keepUvFitted: () => viewport().keepUvFitted,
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
    setSelectedBoneName,
    selectedLocatorName,
    setSelectedLocatorName,
    keepUvFitted: () => viewport().keepUvFitted,
    lockedElements,
    setLockedElements,
    animationDocument,
    setAnimateStatus,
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
    selectedLocatorName,
    selectedCubeIndex,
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
    modelClipboard,
    setModelClipboard,
    setAnimateStatus,
    get emitState() {
      return emitState
    },
    hiddenBones,
    setHiddenBones,
    expandedBones,
    setExpandedBones,
    get clearSelection() {
      return clearSelection
    },
    sidePanel,
    selectedAnimationMarker,
    get onAnimateRemoveMarker() {
      return onAnimateRemoveMarker
    },
    animationDocument,
    selectedAnimation,
    selectedBoneName,
    selectedKeyframeTime,
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    get clearSelectedKeyframe() {
      return clearSelectedKeyframe
    }
  })

  // ── Keyframe clipboard (Animate mode) ─────────────────────────────────

  function keyframeCopyTarget(): { bones: string[]; time: number } | null {
    const marker = selectedAnimationMarker()
    const time = selectedKeyframeTime() ?? marker?.time ?? null
    if (time === null) return null
    const selectedBoneNameValue4 = selectedBoneName()
    const bones = marker?.bones.length
      ? marker.bones
      : selectedBoneNameValue4
        ? [selectedBoneNameValue4]
        : []
    return bones.length > 0 ? { bones, time } : null
  }

  function copySelectedKeyframes(): boolean {
    const selectedAnimationValue5 = selectedAnimation()
    const clip = selectedAnimationValue5
      ? animationDocument()?.animations[selectedAnimationValue5]
      : undefined
    const target = keyframeCopyTarget()
    if (!clip || !target) return false
    const copied = copyKeyframes(clip, target.bones, target.time)
    if (!copied) return false
    setKeyframeClipboard(copied)
    setAnimateStatus(
      `Copied ${Object.keys(copied).length === 1 ? Object.keys(copied)[0] : `${Object.keys(copied).length} bones`} at ${target.time.toFixed(2)}s`
    )
    return true
  }

  /** Paste copied keyframes at the playhead; one copied bone lands on the selected bone. */
  function pasteKeyframesAtPlayhead(): boolean {
    const doc = animationDocument()
    const id = selectedAnimation()
    const clip = id ? doc?.animations[id] : undefined
    const copied = keyframeClipboard()
    if (!doc || !id || !clip || !copied) return false
    const time = Math.round(animateTime() * 100) / 100
    const selectedBoneNameValue6 = selectedBoneName()
    const lockedBones = [...new Set([...Object.keys(copied), selectedBoneNameValue6 ?? ''])].filter(
      bone => bone && isElementLocked(bone)
    )
    const next = pasteKeyframes(clip, copied, time, { target: selectedBoneNameValue6, lockedBones })
    applyAnimationDocument({ ...doc, animations: { ...doc.animations, [id]: next } })
    setSelectedKeyframeTime(time)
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
    selectedBoneName,
    get activeAnimateClip() {
      return activeAnimateClip
    },
    selectedKeyframeChannel,
    selectedAnimation,
    previewRef,
    timelineView,
    writeTimelineView,
    sidePanel,
    get resolvedAnimateDuration() {
      return resolvedAnimateDuration
    },
    animationDocument,
    get persistModelViewState() {
      return persistModelViewState
    },
    get isElementLocked() {
      return isElementLocked
    },
    setAnimateStatus,
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    get emitState() {
      return emitState
    },
    setSelectedAnimationMarker,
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
    const axes = screenAlignedAxes(cameraQuaternion())
    const screen = direction === 'left' || direction === 'right' ? axes.right : axes.up
    const sign = (direction === 'left' || direction === 'down' ? -1 : 1) * screen.sign
    const step = viewport().snapStep * (large ? 10 : 1)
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
      selectedCubeIndex() !== null || selectedLocatorName()
        ? currentBoneValue7
          ? [currentBoneValue7.name]
          : []
        : selectedBoneGroup()
    if (names.length === 0) return
    const hide = names.some(name => isBoneVisible(name))
    setHiddenBones({
      ...hiddenBones(),
      ...Object.fromEntries(names.map(name => [name, hide]))
    })
    persistModelViewState()
  }

  function toggleProjection() {
    updateViewport({
      projection: viewport().projection === 'perspective' ? 'orthographic' : 'perspective'
    })
  }

  function frameAll() {
    previewRef()?.getViewer()?.setCameraView(cameraView())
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
  const textureWidth = createMemo(
    () => activeGeometry()?.description.texture_width ?? uvTextureSize()?.width ?? 16
  )
  const textureHeight = createMemo(
    () => activeGeometry()?.description.texture_height ?? uvTextureSize()?.height ?? 16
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
    setSelectedFace,
    textureWidth,
    textureHeight,
    uvPxPerTexel,
    setUvPxPerTexel,
    getViewport: () => modelTexturePanelRef()?.viewportRef ?? null,
    emitState: () => emitState(),
    mutate,
    cubePatch: kind => cubePatch(kind),
    beginGesture,
    endGesture,
    publish
  })
  const { scrollUvSelectionIntoView } = uvEdits

  // ── Outliner model ────────────────────────────────────────────────────

  const outlinerModel = createMemo<ModelOutlinerTreeModel>(() => ({
    document: document()!,
    seedGroupedGeometries: seedGroupedGeometries().map(entry => ({
      geometryId: entry.geometryId
    })),
    selectedSeedGeometryId: selectedSeedGeometryId(),
    selectedGeometryIndex: selectedGeometryIndex(),
    bones: plainBones(),
    expandedBones: expandedBones(),
    selectedBoneName: selectedBoneName(),
    selectedBoneGroup: selectedBoneGroup(),
    selectedCubes: selectedCubes().map(entry => ({ bone: entry.bone.name, index: entry.index })),
    selectedLocatorName: selectedLocatorName(),
    outlinerDropHint: outlinerDnd.outlinerDropHint(),
    canPaste: modelClipboard() !== null,
    actions: {
      switchSeedGeometry,
      selectGeometry: value => {
        setSelectedGeometryIndex(value)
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
      focusSelection: () => previewRef()?.focusSelection()
    }
  }))

  // ── Viewport HUD ──────────────────────────────────────────────────────

  /** Outlined but gizmo-less multi-selection members. */
  const editExtraSelections = createMemo(() => {
    if (sidePanel() === 'animate') return []
    if (selectedCubeIndex() !== null) {
      return selectedCubes()
        .slice(1)
        .map(entry => ({ bone: entry.bone.name, cube: entry.index }))
    }
    if (!selectedLocatorName()) {
      return selectedBoneGroup()
        .filter(name => name !== selectedBoneName())
        .map(name => ({ bone: name, cube: null }))
    }
    return []
  })

  function elementLabel(target: { bone: string; cube: number | null; locator?: string | null }) {
    if (target.locator) return `${target.bone} › ${target.locator}`
    return target.cube === null ? target.bone : `${target.bone} › cube ${target.cube + 1}`
  }

  const hoverLabel = createMemo(() => {
    const hovered = hoveredElement()
    return hovered ? elementLabel(hovered) : null
  })
  const selectionLabel = createMemo(() => {
    const count = selectionCount()
    if (count <= 1) return null
    return `${count} ${selectedCubeIndex() !== null ? 'cubes' : 'bones'} selected`
  })
  const viewportStats = createMemo(() => {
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
    setHoveredElement(hit ? { bone: hit.bone, cube: hit.cube, locator: hit.locator ?? null } : null)
  }

  function onCameraChange(state: ModelViewerCameraState) {
    setCameraQuaternion(state.quaternion)
    const viewportValue10 = viewport()
    if (state.projection !== viewportValue10.projection) {
      writeViewport({ ...viewportValue10, projection: state.projection })
    }
  }

  // ── Watchers ──────────────────────────────────────────────────────────

  createEffect(
    () => props.context?.revision?.(),
    () =>
      untrack(() => {
        const documentValue11 = document()
        if (documentValue11 && texturePaths().length === 0) {
          void resolveTexturesForActiveGeometry()
        }
        if (documentValue11 && !animationDocument()) {
          void preloadAnimationData()
        }
        // Retry failed seed-to-geometry discovery after the Rust index changes,
        // without replacing a successfully loaded or dirty editing session.
        if (documentValue11 || !(error() || session.missingAssets().length)) return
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
        if (previous && document()) {
          // Persist UI/document state under the path we are leaving.
          writeModelViewState()
        }
        resetInitialAnimateApplied()
        void initDocument()
      }),
    { defer: true }
  )
  createEffect(
    () => texturePath(),
    path =>
      untrack(() => {
        if (suppressUvTextureWatch) return
        void updateUvTextureWithContext(path)
      }),
    { defer: true }
  )
  createEffect(
    () => [selectedBoneName(), selectedCubeIndex(), selectedLocatorName(), selectedFace()] as const,
    () =>
      untrack(() => {
        if (!selectedBoneName()) return
        // The outliner reveals its own rows; the UV workspace may settle after mount.
        void whenSettled(() =>
          requestAnimationFrame(() =>
            scrollUvSelectionIntoView(modelTexturePanelRef()?.viewportRef ?? null)
          )
        )
      }),
    { defer: true }
  )
  createEffect(
    () => selectedGeometryIndex(),
    index =>
      untrack(() => {
        if (restoringSelection()) {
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
      tool(),
      sidePanel(),
      modelResource()?.history.undoSize,
      modelResource()?.history.redoSize
    ],
    () => untrack(emitState),
    { defer: true }
  )
  createEffect(
    () => modelClipboard(),
    () => untrack(() => emitState()),
    { defer: true }
  )

  // ── Keyboard (keys that are not rebindable actions) ───────────────────

  function onEditorKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || !runtime.isShown() || !runtime.ownsKey(event)) return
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
    const sidePanelValue12 = sidePanel()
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
      if (sidePanelValue12 === 'animate' && selectedKeyframeTime() != null) {
        clearSelectedKeyframe()
        return
      }
      if (selectionCount() > 1 || tool() === 'select') {
        clearSelection()
        return
      }
      setTool('select')
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────

  onSettled(() =>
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
      else if (untrack(playingAnimationIds).length) startAnimateTransport()
    },
    { defer: true }
  )

  onCleanup(() => {
    cancelPreviewFrame()
    session.dispose()
    if (indexRetryTimer) clearTimeout(indexRetryTimer)
    stopAnimateTransport()
    const viewer = previewRef()?.getViewer() ?? null
    stopViewerAnimation(viewer)
    flushScrubSeekRaf()
    clearModelReadyReloadTimer()
    window.removeEventListener('keydown', onEditorKeydown)
    disposeUvTexture()
    if (textureUnsubscribe) textureUnsubscribe()
  })

  const onTextureChange = viewAssetListener(() => {
    const path = untrack(texturePath)
    if (path) void updateUvTextureWithContext(path)
  })
  createEffect(
    () => texturePath(),
    path =>
      untrack(() => {
        emitState()
        textureUnsubscribe?.()
        textureUnsubscribe = null
        if (!path) return
        textureUnsubscribe =
          props.context?.assetStore?.subscribeAsset([path], onTextureChange) ?? null
      }),
    { defer: true }
  )

  // Logic edits the entity's controller files and the brush its texture, so
  // undo there steps through those writes; elsewhere through the geometry's.
  const editingFiles = () => studioFocus() === 'behaviour' || !!previewRef()?.brush()
  const files = () => previewRef()
  const canUndo = () =>
    editingFiles()
      ? (files()?.canUndoFileEdit() ?? false)
      : (modelResource()?.history.undoSize ?? 0) > 0
  const canRedo = () =>
    editingFiles()
      ? (files()?.canRedoFileEdit() ?? false)
      : (modelResource()?.history.redoSize ?? 0) > 0
  function studioUndo() {
    if (sidePanel() === 'animate') return undoAnimation()
    if (editingFiles()) return files()?.undoFileEdit()
    return undo()
  }
  function studioRedo() {
    if (sidePanel() === 'animate') return redoAnimation()
    if (editingFiles()) return files()?.redoFileEdit()
    return redo()
  }
  const animating = () => sidePanel() === 'animate'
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
        focusSelection: () => previewRef()?.focusSelection(),
        frameAll,
        setCameraView,
        toggleProjection,
        updateViewport,
        toggleAnimatePlayback: () => toggleAnimatePlayback(),
        stopAnimatePlayback: stopSelectedAnimation,
        addAnimateKeyframe: () => addAnimateKeyframeAtTime(selectedKeyframeTime() ?? animateTime()),
        addBone: () => addBone(false),
        addChildBone: () => addBone(true),
        addCube,
        addLocator,
        duplicateSelection,
        groupSelection,
        hideSelection,
        showAllBones: setAllBonesVisible,
        focusOutlinerFilter: () => outlinerTreeRef()?.focusFilter(),
        deleteSelection
      }
    },
    beforeClose: session.beforeClose,
    reload: loadDocument,
    flush: session.flush,
    hasPendingEdits: session.hasPendingEdits,
    heldBytes: () => previewRef()?.heldBytes() ?? 0,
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
      animating() ? keyframeClipboard() !== null : modelClipboard() !== null,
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
    setDocument,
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
    setTexturePath,
    texturePaths,
    setTexturePaths,
    setPreviewRef,
    setModelTexturePanelRef,
    setOutlinerTreeRef,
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
    setStudioFocus,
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
        return selectedBoneName()
      },
      get clipId() {
        return selectedAnimation()
      },
      get status() {
        return animateStatus()
      },
      get channel() {
        return selectedKeyframeChannel()
      },
      get keys() {
        return graphKeys()
      },
      get samples() {
        return graphSamples()
      },
      get selectedTime() {
        return selectedKeyframeTime()
      },
      get locked() {
        return currentElementLocked()
      },
      seek: onAnimateSeek,
      selectKey: selectGraphKey,
      setChannel: (channel: ReturnType<typeof selectedKeyframeChannel>) => {
        setSelectedKeyframeChannel(channel)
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

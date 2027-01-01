import { untrack } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import { createEffect } from '@solidjs/signals'
import {
  AnimationEditingSession,
  parseAnimationDocument,
  toViewerAnimationClips,
  type AnimationDocument
} from '@salplabs/editor-model'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { collectSoundEffectNames } from '../animationSounds'
import type {
  ModelAnimationBindingOptions,
  ModelAnimationPreviewViewer,
  OnionMode
} from '../modelAnimationBindingTypes'
import { createAnimationBindingState } from './animationBindingState'
import { createAnimationClipCommands } from './animationClipCommands'
import { createAnimationDiscovery } from './animationDiscovery'
import { createAnimationEvents } from './animationEvents'
import { createAnimationKeyframeValues } from './animationKeyframeValues'
import { createAnimationMarkerCommands } from './animationMarkerCommands'
import { createAnimationPoseCommands } from './animationPoseCommands'
import { createAnimationTimelineSelection } from './animationTimelineSelection'
import { createAnimationViewState } from './animationViewState'

import {
  resolveConnectedAnimationPaths as resolveConnectedAnimationPathsSource,
  resolveConnectedAnimationPathsWithRetry as resolveConnectedAnimationPathsWithRetrySource
} from '../modelResourceSources'

export type {
  ModelAnimationBindingOptions,
  ModelAnimationBindingProps,
  ModelAnimationPreviewViewer,
  OnionMode,
  PendingKeyframeFormatConversion
} from '../modelAnimationBindingTypes'

/** Owns animation document state, clip list, and play/pause/seek wiring. */
export function useModelAnimationBinding(options: ModelAnimationBindingOptions) {
  const {
    props,
    storedModelView,
    modelResource,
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
    activeGeometry,
    connectedAnimationPaths,
    setConnectedAnimationPaths,
    persistModelEditLayout,
    emitState,
    isElementLocked,
    selectBone,
    undo,
    redo
  } = options
  const document = options.document

  // Hoisted shared editing state — declared once in the panel so the edit
  // session and this binding observe the same ref instances.
  const animationDocument = options.animationDocument
  const setAnimationDocument = options.setAnimationDocument
  const activeAnimationPath = options.activeAnimationPath
  const setActiveAnimationPath = options.setActiveAnimationPath
  const animationIds = options.animationIds
  const setAnimationIds = options.setAnimationIds
  const selectedAnimation = options.selectedAnimation
  const setSelectedAnimation = options.setSelectedAnimation
  const animateStatus = options.animateStatus
  const setAnimateStatus = options.setAnimateStatus
  const bindAnimationSource = options.bindAnimationSource
  const readAnimationSource = options.readAnimationSource

  function captureAnimationSource() {
    const context = props.context
    const path = props.path
    const resource = modelResource()
    const preferredGeometryId = activeGeometry()?.description.identifier ?? props.seedIdentifier
    const animationPath = activeAnimationPath()
    return {
      context,
      path,
      preferredGeometryId,
      extraPaths: [props.animationPath, animationPath],
      existingPaths: [...connectedAnimationPaths()],
      isCurrent: () =>
        context === props.context &&
        path === props.path &&
        resource === modelResource() &&
        preferredGeometryId === (activeGeometry()?.description.identifier ?? props.seedIdentifier)
    }
  }

  async function resolveConnectedAnimationPaths(
    resolveOptions?: { force?: boolean },
    isCurrent = () => true
  ): Promise<string[]> {
    const source = captureAnimationSource()
    const request = animateLoadRequest
    const paths = await resolveConnectedAnimationPathsSource(source, resolveOptions)
    if (source.isCurrent() && request === animateLoadRequest && isCurrent())
      setConnectedAnimationPaths(paths)
    return paths
  }

  async function resolveConnectedAnimationPathsWithRetry(
    isCurrent = () => true
  ): Promise<string[]> {
    const source = captureAnimationSource()
    const request = animateLoadRequest
    const paths = await resolveConnectedAnimationPathsWithRetrySource(source)
    if (source.isCurrent() && request === animateLoadRequest && isCurrent())
      setConnectedAnimationPaths(paths)
    return paths
  }

  const previewRef = () => options.getPreviewPanel()

  const {
    timelineZoom,
    setTimelineZoom,
    timelinePoseExpanded,
    setTimelinePoseExpanded,
    timelineEventsExpanded,
    setTimelineEventsExpanded,
    animationImportPath,
    writeAnimationImportPath,
    playingAnimationIds,
    setPlayingAnimationIds,
    pausedAnimationIds,
    setPausedAnimationIds,
    animateTime,
    setAnimateTime,
    animateLength,
    setAnimateLength,
    animatePlaybackSpeed,
    writeAnimatePlaybackSpeed,
    selectedKeyframeTime,
    setSelectedKeyframeTime,
    selectedKeyframeChannel,
    setSelectedKeyframeChannel,
    selectedKeyframeSide,
    setSelectedKeyframeSide,
    selectedKeyframeFormat,
    setSelectedKeyframeFormat,
    selectedAnimationMarker,
    setSelectedAnimationMarker,
    keyframeFormatWarning,
    setKeyframeFormatWarning,
    keyframeFormatConfirmOpen,
    setKeyframeFormatConfirmOpen,
    pendingKeyframeFormatConversion,
    setPendingKeyframeFormatConversion,
    eventDraftTrack,
    writeEventDraftTrack,
    eventDraftTime,
    writeEventDraftTime,
    eventDraftValue,
    writeEventDraftValue,
    selectedAnimateEvent,
    setSelectedAnimateEvent,
    clipOptionsOpen,
    writeClipOptionsOpen,
    clipOptionsTarget,
    setClipOptionsTarget
  } = createAnimationBindingState(storedModelView.animateTime)

  type EditTarget = {
    bone: string | null
    time: number | null
    channel: import('@salplabs/editor-model').AnimationTransformChannel
  }
  // Command selection is accepted before its native presentation is published.
  let editTarget: EditTarget = {
    bone: selectedBoneName(),
    time: selectedKeyframeTime(),
    channel: selectedKeyframeChannel()
  }
  const snapshotEditTarget = () => ({ ...editTarget })
  const setEditTarget = (target: EditTarget) => {
    editTarget = target
  }
  createEffect(
    () => ({
      bone: selectedBoneName(),
      time: selectedKeyframeTime(),
      channel: selectedKeyframeChannel()
    }),
    setEditTarget
  )

  const animationEdits = new AnimationEditingSession({
    capture: () => {
      const document = animationDocument()
      if (!document) return null
      const path = activeAnimationPath()
      const seed = props.path
      const context = props.context
      const resource = modelResource()
      const animationId = selectedAnimation()
      return {
        document,
        animationId,
        isCurrent: () =>
          animationDocument() === document &&
          activeAnimationPath() === path &&
          props.path === seed &&
          props.context === context &&
          modelResource() === resource &&
          selectedAnimation() === animationId
      }
    },
    apply: applyAnimationDocument,
    undo,
    redo
  })

  let initialAnimateApplied = false
  let animateLoadRequest = 0
  // Resume playback after scrubbing if it was playing when the drag started.
  let scrubResumePlayback = false
  let scrubSeekRaf: number | null = null
  let scrubSeekPending: number | null = null
  const {
    animationDirty,
    setAnimatePoseTool,
    posedBoneNames,
    setPosedBoneNames,
    activeAnimateClip,
    clipOptionsClip,
    clipOptionsMinimumLength,
    shortClipLabel,
    animateKeyframeTimes,
    animateChannelLanes,
    animateBoneOptions,
    animatePoseDetails,
    animateSelectedPose,
    animateEventTimes,
    animateEvents,
    animateEventRows,
    eventDraftField,
    updateEventDraftField,
    eventDraftBoolean,
    updateEventDraftBoolean,
    selectAnimateEvent,
    resolvedAnimateDuration,
    selectedKeyframeDelta,
    onionEnabled,
    writeOnionEnabled,
    onionMode,
    writeOnionMode,
    onionOpacity,
    writeOnionOpacity,
    onionKeyedBonesOnly,
    writeOnionKeyedBonesOnly,
    animationOverlays,
    refreshAnimateOverlays,
    animatePlaying,
    timelinePlayhead,
    stopViewerAnimation,
    stopAnimateTransport,
    startAnimateTransport,
    clampAnimateTime,
    isClipMarkedPlaying,
    isClipPaused,
    pauseSelectedAnimation,
    resumeSelectedAnimation,
    stopAnimationClip,
    stopSelectedAnimation,
    selectedKeyframeDetail,
    selectedKeyframeChannelDetail,
    selectedKeyframeSideDetail,
    selectedBoneRelativeTo,
    selectedKeyframeSideEval
  } = createAnimationViewState({
    playingAnimationIds,
    setPlayingAnimationIds,
    pausedAnimationIds,
    setPausedAnimationIds,
    get modelResource() {
      return modelResource
    },
    selectedAnimation,
    animationDocument,
    clipOptionsTarget,
    get bones() {
      return bones
    },
    get isElementLocked() {
      return isElementLocked
    },
    selectedBoneName,
    selectedKeyframeTime,
    setSelectedKeyframeTime,
    selectedKeyframeChannel,
    eventDraftValue,
    writeEventDraftValue,
    setSelectedAnimationMarker,
    setSelectedAnimateEvent,
    writeEventDraftTrack,
    writeEventDraftTime,
    get onAnimateSeek() {
      return onAnimateSeek
    },
    animateLength,
    setAnimateLength,
    sidePanel,
    get previewRef() {
      return previewRef
    },
    animateTime,
    setAnimateTime,
    get emitState() {
      return emitState
    },
    selectedKeyframeSide,
    setSelectedKeyframeFormat,
    setKeyframeFormatWarning
  })

  let modelReadyReloadTimer: ReturnType<typeof setTimeout> | null = null
  const {
    invalidate: invalidateDiscovery,
    waitForPreviewViewer,
    reloadViewerAnimations,
    loadAnimateClips,
    onPreviewModelReady,
    preloadAnimationData
  } = createAnimationDiscovery({
    effects: () => previewRef()?.getEffects?.() ?? null,
    get modelReadyReloadTimer() {
      return modelReadyReloadTimer
    },
    set modelReadyReloadTimer(value) {
      modelReadyReloadTimer = value
    },
    get previewRef() {
      return previewRef
    },

    animationDocument,
    setAnimationDocument,
    get props() {
      return props
    },
    setAnimateStatus,
    get stopViewerAnimation() {
      return stopViewerAnimation
    },
    animatePlaybackSpeed,
    get activeGeometry() {
      return activeGeometry
    },
    sidePanel,
    get animatePlaying() {
      return animatePlaying
    },
    selectedAnimation,
    setSelectedAnimation,
    playingAnimationIds,
    setPlayingAnimationIds,
    get stopAnimateTransport() {
      return stopAnimateTransport
    },
    get emitState() {
      return emitState
    },
    setAnimateLength,
    get clampAnimateTime() {
      return clampAnimateTime
    },
    animateTime,
    setAnimateTime,
    pausedAnimationIds,
    setPausedAnimationIds,
    get startAnimateTransport() {
      return startAnimateTransport
    },
    get refreshAnimateOverlays() {
      return refreshAnimateOverlays
    },
    get animateLoadRequest() {
      return animateLoadRequest
    },
    set animateLoadRequest(value) {
      animateLoadRequest = value
    },
    get captureAnimationSource() {
      return captureAnimationSource
    },
    activeAnimationPath,
    connectedAnimationPaths,
    get resolveConnectedAnimationPathsWithRetry() {
      return resolveConnectedAnimationPathsWithRetry
    },
    get resolveConnectedAnimationPaths() {
      return resolveConnectedAnimationPaths
    },
    animationIds,
    setAnimationIds,
    get readAnimationSource() {
      return readAnimationSource
    },
    get modelResource() {
      return modelResource
    },
    setPosedBoneNames,
    get bindAnimationSource() {
      return bindAnimationSource
    },
    setSelectedKeyframeTime,
    document
  })

  function applyAnimationDocument(next: AnimationDocument) {
    const previous = animationDocument()
    const viewer = previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
    const soundNamesChanged =
      !!previous &&
      !jsonEquals(collectSoundEffectNames(previous).sort(), collectSoundEffectNames(next).sort())
    const canPatch =
      !!previous && !soundNamesChanged && !!viewer?.upsertAnimation && !!viewer.removeAnimation
    if (canPatch) {
      const nextClips = toViewerAnimationClips(next)
      for (const id of Object.keys(previous.animations)) {
        if (!Object.prototype.hasOwnProperty.call(next.animations, id)) viewer.removeAnimation?.(id)
      }
      for (const [id, clip] of Object.entries(next.animations)) {
        if (previous.animations[id] !== clip) viewer.upsertAnimation?.(id, nextClips[id])
      }
      viewer.setAnimationPlaybackSpeed?.(animatePlaybackSpeed())
      viewer.selectAnimation?.(selectedAnimation())
    }
    options.applyAnimationEdit(next)
    if (!canPatch) void reloadViewerAnimations({ play: animatePlaying(), document: next })
    emitState()
  }

  async function selectAnimationFile(path: string) {
    const activeAnimationPathValue1 = activeAnimationPath()
    if (!path || sameDocumentPath(path, activeAnimationPathValue1)) return
    const request = ++animateLoadRequest
    const source = captureAnimationSource()
    const isCurrent = () => request === animateLoadRequest && source.isCurrent()
    await readAnimationSource(path, isCurrent)
    if (!isCurrent()) return
    setAnimationDocument(null)
    setSelectedAnimation(null)
    setPlayingAnimationIds([])
    setPausedAnimationIds([])
    stopAnimateTransport()
    emitState()
    await whenSettled()
    await loadAnimateClips({ force: true, play: false })
  }

  /** Import all clips from another linked Bedrock animation file into the active file. */
  async function importAnimationFile() {
    const ctx = props.context
    const activePath = activeAnimationPath()
    if (!ctx || !activePath) return
    const result = await animationEdits.importClips(async () => {
      const paths = await resolveConnectedAnimationPaths({ force: true })
      const candidates = paths.filter(path => !sameDocumentPath(path, activePath))
      const animationImportPathValue2 = animationImportPath()
      const path =
        animationImportPathValue2 &&
        candidates.some(entry => sameDocumentPath(entry, animationImportPath()!))
          ? animationImportPathValue2
          : (candidates[0] ?? null)
      if (!path) return null
      const source = ctx.assetStore
        ? await ctx.assetStore.readAssetText(path)
        : await ctx.readText(path)
      return { path, document: await parseAnimationDocument(source, ctx.parseJsonc) }
    })
    if (result.status === 'stale') return
    if (result.status === 'changed') {
      setAnimationIds(Object.keys(result.document.animations))
      setSelectedAnimation(result.selectedAnimation)
      writeAnimationImportPath(result.path)
    }
    setAnimateStatus(result.message)
    emitState()
  }

  function maybeApplyInitialAnimateMode() {
    if (initialAnimateApplied || loading()) return
    if (props.initialTool !== 'animate') return
    initialAnimateApplied = true
    openAnimatePanel()
  }

  /** Open the animate side panel (does not toggle closed if already open). */
  function openAnimatePanel() {
    if (props.animationPath) setActiveAnimationPath(props.animationPath)
    // Camera orbit must work immediately; pose tools are opted into with W/E/R.
    writeTool('select')
    const selectedAnimationValue3 = selectedAnimation()
    const resumeSelected =
      selectedAnimationValue3 != null && playingAnimationIds().includes(selectedAnimationValue3)
    if (sidePanel() === 'animate') {
      void loadAnimateClips({ force: true, play: resumeSelected }).then(() =>
        refreshAnimateOverlays()
      )
      emitState()
      return
    }
    setSidePanel('animate')
    persistModelEditLayout()
    emitState()
  }

  function stopAnimatePresentation() {
    invalidateDiscovery('viewer')
    stopAnimateTransport()
    const viewer = previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
    // Stop viewport effects so particles cannot survive a closed Animate panel.
    stopViewerAnimation(viewer)
    viewer?.resetToBindPose?.()
    viewer?.setOnionSkin?.(null)
    viewer?.setKeyframeBoneHighlights?.(null)
    animationOverlays.reset()
  }

  function bindAnimatePresentation() {
    // Supersede background discovery before it can replace a panel-triggered
    // load with a stale request.
    invalidateDiscovery('preload')
    writeTool('select')
    const selectedAnimationValue4 = selectedAnimation()
    void loadAnimateClips({
      force: true,
      play:
        selectedAnimationValue4 != null && playingAnimationIds().includes(selectedAnimationValue4)
    }).then(() => refreshAnimateOverlays())
  }

  // Every activation route (action bar, shared rail, mobile tab, session restore)
  // converges on layout state. Data is preloaded separately; this watcher only
  // attaches or detaches the preview presentation when that state changes.
  createEffect(
    () => [sidePanel(), loading()] as const,
    ([next, isLoading], previousValue) =>
      untrack(() => {
        const [previous, wasLoading] = previousValue ?? [undefined, undefined]
        if (previous === 'animate' && next !== 'animate') stopAnimatePresentation()
        if (next === 'animate' && !isLoading && (previous !== 'animate' || wasLoading)) {
          bindAnimatePresentation()
        }
      }),
    { defer: true }
  )

  const { captureAnimationPoses, addAnimateKeyframeAtTime } = createAnimationPoseCommands({
    get previewRef() {
      return previewRef
    },

    get isElementLocked() {
      return isElementLocked
    },
    selectedKeyframeTime,
    setSelectedKeyframeTime,
    selectedKeyframeChannel,
    setSelectedKeyframeChannel,
    tool,
    animationDocument,
    selectedAnimation,
    posedBoneNames,
    setPosedBoneNames,
    selectedBoneName,
    setAnimateStatus,
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    animateTime,
    setAnimateTime,
    setSelectedAnimationMarker,
    animateLength,
    setAnimateLength,
    get bones() {
      return bones
    }
  })

  const { commitAnimationEvent, removeSelectedAnimationEvent, duplicateSelectedAnimationEvent } =
    createAnimationEvents({
      get animationEdits() {
        return animationEdits
      },
      eventDraftTrack,
      writeEventDraftTrack,
      eventDraftTime,
      writeEventDraftTime,
      eventDraftValue,
      writeEventDraftValue,
      selectedAnimateEvent,
      setSelectedAnimateEvent,
      setAnimateStatus,
      animateLength,
      setAnimateLength,
      get onAnimateSeek() {
        return onAnimateSeek
      }
    })

  const undoAnimation = () => animationEdits.undo()
  const redoAnimation = () => animationEdits.redo()

  const {
    onAnimateSeek,
    flushScrubSeekRaf,
    formatDelta,
    onAnimateSelectKeyframe,
    onAnimateFocusKeyframe,
    onAnimateSelectPose,
    onAnimateSelectMarker,
    onAnimateAddBone,
    onAnimateRemoveAnimationBone,
    onAnimateSelectKeyframeChannel,
    onAnimateSelectKeyframeSide,
    clearSelectedKeyframe,
    navigateAnimateKeyframe,
    onAnimateScrubStart,
    onAnimateScrubEnd
  } = createAnimationTimelineSelection({
    stopAnimateTransport,
    snapshotEditTarget,
    setEditTarget,
    get scrubSeekRaf() {
      return scrubSeekRaf
    },
    set scrubSeekRaf(value) {
      scrubSeekRaf = value
    },
    get scrubSeekPending() {
      return scrubSeekPending
    },
    set scrubSeekPending(value) {
      scrubSeekPending = value
    },
    get previewRef() {
      return previewRef
    },
    selectedAnimation,
    get refreshAnimateOverlays() {
      return refreshAnimateOverlays
    },
    get clampAnimateTime() {
      return clampAnimateTime
    },
    animateTime,
    setAnimateTime,
    setPosedBoneNames,
    selectedKeyframeTime,
    setSelectedKeyframeTime,
    get emitState() {
      return emitState
    },
    get clearSelectedAnimateEvent() {
      return clearSelectedAnimateEvent
    },
    selectedAnimationMarker,
    setSelectedAnimationMarker,
    selectedKeyframeChannel,
    setSelectedKeyframeChannel,
    get animateChannelLanes() {
      return animateChannelLanes
    },
    animationDocument,
    get bones() {
      return bones
    },
    get isElementLocked() {
      return isElementLocked
    },
    setAnimateStatus,
    get captureAnimationPoses() {
      return captureAnimationPoses
    },
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    selectedBoneName,
    setSelectedBoneName,
    animateLength,
    setAnimateLength,
    setSelectedKeyframeSide,
    get selectBone() {
      return selectBone
    },
    setSelectedBoneGroup,
    setSelectedCubeIndex,
    setSelectedLocatorName,
    get animateKeyframeTimes() {
      return animateKeyframeTimes
    },
    get scrubResumePlayback() {
      return scrubResumePlayback
    },
    set scrubResumePlayback(value) {
      scrubResumePlayback = value
    },
    get animatePlaying() {
      return animatePlaying
    },
    get startAnimateTransport() {
      return startAnimateTransport
    }
  })

  const {
    clearSelectedAnimateEvent,
    onAnimateMoveKeyframe,
    onAnimateSelectEvent,
    onAnimateAddEvent,
    onAnimateMoveEvent,
    onAnimateRemoveEvent,
    toggleTimelinePoseRows,
    toggleTimelineEventRows,
    updateTimelineZoom,
    onAnimateRemoveMarker
  } = createAnimationMarkerCommands({
    animationDocument,
    selectedAnimation,
    get isElementLocked() {
      return isElementLocked
    },
    setAnimateStatus,
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    setSelectedKeyframeTime,
    setAnimateTime,
    selectedAnimationMarker,
    setSelectedAnimationMarker,
    get emitState() {
      return emitState
    },
    get animateEvents() {
      return animateEvents
    },
    get selectAnimateEvent() {
      return selectAnimateEvent
    },
    setSelectedAnimateEvent,
    writeEventDraftValue,
    writeEventDraftTrack,
    writeEventDraftTime,
    get commitAnimationEvent() {
      return commitAnimationEvent
    },
    get animationEdits() {
      return animationEdits
    },
    get onAnimateSeek() {
      return onAnimateSeek
    },
    get removeSelectedAnimationEvent() {
      return removeSelectedAnimationEvent
    },
    timelinePoseExpanded,
    setTimelinePoseExpanded,
    get persistModelEditLayout() {
      return persistModelEditLayout
    },
    timelineEventsExpanded,
    setTimelineEventsExpanded,
    setTimelineZoom
  })

  const {
    onAnimateClipChange,
    uniqueAnimationId,
    copyRawAnimationValue,
    onAnimateDeleteSelectedChannel,
    onAnimateKeyframeFormatConfirm,
    onAnimateKeyframeFormatDialogOpenChange,
    onAnimateSelectKeyframeFormat,
    updateSelectedKeyframeSimpleAxis,
    updateSelectedKeyframeSimpleMolang,
    updateSelectedKeyframeSideAxis,
    updateSelectedKeyframeSideMolang,
    updateSelectedKeyframeObjectField,
    updateSelectedBoneRelativeTo
  } = createAnimationKeyframeValues({
    snapshotEditTarget,
    animationDocument,
    selectedAnimation,
    setSelectedAnimation,
    selectedBoneName,
    setSelectedKeyframeTime,
    get isElementLocked() {
      return isElementLocked
    },
    selectedKeyframeChannel,
    setSelectedKeyframeChannel,
    setAnimateStatus,
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    setSelectedAnimationMarker,
    get emitState() {
      return emitState
    },
    setKeyframeFormatWarning,
    setSelectedKeyframeFormat,
    get onAnimateSeek() {
      return onAnimateSeek
    },
    pendingKeyframeFormatConversion,
    setPendingKeyframeFormatConversion,
    setKeyframeFormatConfirmOpen,
    get selectedKeyframeChannelDetail() {
      return selectedKeyframeChannelDetail
    },
    get selectedKeyframeSideDetail() {
      return selectedKeyframeSideDetail
    },
    setSelectedKeyframeSide,
    setSelectedAnimateEvent,
    writeEventDraftValue,
    setPosedBoneNames,
    setAnimateLength,
    get previewRef() {
      return previewRef
    },

    get resolvedAnimateDuration() {
      return resolvedAnimateDuration
    },
    animateTime,
    setAnimateTime,
    get animatePlaying() {
      return animatePlaying
    },
    get startAnimateTransport() {
      return startAnimateTransport
    },
    get refreshAnimateOverlays() {
      return refreshAnimateOverlays
    }
  })

  const {
    toggleClipPlayingAsync,
    openClipOptions,
    applyClipOptions,
    createAnimationClip,
    duplicateAnimationClip,
    deleteAnimationClip,
    setAnimatePlaybackSpeed,
    toggleClipPlaying
  } = createAnimationClipCommands({
    animationDocument,
    selectedAnimation,
    setSelectedAnimation,
    get onAnimateClipChange() {
      return onAnimateClipChange
    },
    setClipOptionsTarget,
    writeClipOptionsOpen,
    get copyRawAnimationValue() {
      return copyRawAnimationValue
    },
    get previewRef() {
      return previewRef
    },

    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    setAnimationIds,
    setAnimateLength,
    get emitState() {
      return emitState
    },
    get uniqueAnimationId() {
      return uniqueAnimationId
    },
    setSelectedKeyframeTime,
    playingAnimationIds,
    setPlayingAnimationIds,
    get stopViewerAnimation() {
      return stopViewerAnimation
    },
    pausedAnimationIds,
    setPausedAnimationIds,
    writeAnimatePlaybackSpeed,
    get isClipPaused() {
      return isClipPaused
    },
    get resumeSelectedAnimation() {
      return resumeSelectedAnimation
    },
    get isClipMarkedPlaying() {
      return isClipMarkedPlaying
    },
    get pauseSelectedAnimation() {
      return pauseSelectedAnimation
    },
    setPosedBoneNames,
    get waitForPreviewViewer() {
      return waitForPreviewViewer
    },
    get reloadViewerAnimations() {
      return reloadViewerAnimations
    },
    get resolvedAnimateDuration() {
      return resolvedAnimateDuration
    },
    animateTime,
    setAnimateTime,
    setAnimateStatus,
    get startAnimateTransport() {
      return startAnimateTransport
    },
    get refreshAnimateOverlays() {
      return refreshAnimateOverlays
    }
  })

  createEffect(
    () => [props.animationPath, props.initialTool, props.path, props.animateLaunchId] as const,
    () =>
      untrack(() => {
        initialAnimateApplied = false
        if (!loading()) maybeApplyInitialAnimateMode()
      }),
    { defer: true }
  )

  async function toggleAnimatePlayback() {
    const id = selectedAnimation()
    if (!id || !animationDocument()) return
    if (animatePlaying()) {
      pauseSelectedAnimation()
    } else if (isClipPaused(id)) {
      resumeSelectedAnimation()
    } else {
      // Timeline transport mirrors the selected clip's overview play toggle.
      await toggleClipPlayingAsync(id)
    }
  }
  return {
    timeline: {
      get hasActiveClip() {
        return !!activeAnimateClip()
      },
      get duration() {
        return resolvedAnimateDuration()
      },
      get currentTime() {
        return timelinePlayhead()
      },
      get keyframeTimes() {
        return animateKeyframeTimes()
      },
      get channelLanes() {
        return animateChannelLanes()
      },
      get poseDetails() {
        return animatePoseDetails()
      },
      get animationBones() {
        return animateBoneOptions()
      },
      get eventTimes() {
        return animateEventTimes()
      },
      get eventRows() {
        return animateEventRows()
      },
      get selectedMarker() {
        return selectedAnimationMarker()
      },
      get selectedPose() {
        return animateSelectedPose()
      },
      get selectedEvent() {
        return selectedAnimateEvent()
      },
      get zoom() {
        return timelineZoom()
      },
      get poseExpanded() {
        return timelinePoseExpanded()
      },
      get eventsExpanded() {
        return timelineEventsExpanded()
      },
      get selectedTime() {
        return selectedKeyframeTime()
      },
      get selectedKeyframeDetail() {
        return selectedKeyframeDetail()
      },
      get selectedKeyframeChannel() {
        return selectedKeyframeChannel()
      },
      get selectedKeyframeFormat() {
        return selectedKeyframeFormat()
      },
      get keyframeFormatWarning() {
        return keyframeFormatWarning()
      },
      get selectedKeyframeSide() {
        return selectedKeyframeSide()
      },
      get selectedKeyframeChannelDetail() {
        return selectedKeyframeChannelDetail()
      },
      get selectedKeyframeSideDetail() {
        return selectedKeyframeSideDetail()
      },
      get selectedKeyframeSideEval() {
        return selectedKeyframeSideEval()
      },
      get selectedBoneName() {
        return selectedBoneName()
      },
      get selectedKeyframeDelta() {
        return selectedKeyframeDelta()
      },
      get currentElementLocked() {
        return options.currentElementLocked()
      },
      get selectedBoneRelativeTo() {
        return selectedBoneRelativeTo()
      },
      get eventDraftTrack() {
        return eventDraftTrack()
      },
      get eventDraftTime() {
        return eventDraftTime()
      },
      setEventDraftTime: (value: string) => {
        writeEventDraftTime(value)
      },
      get eventDraftValue() {
        return eventDraftValue()
      },
      eventDraftField,
      eventDraftBoolean,
      setEventDraftTrack: (value: import('@salplabs/editor-model').AnimationEventTrackName) => {
        writeEventDraftTrack(value)
      },
      setEventDraftValue: (value: string) => {
        writeEventDraftValue(value)
      },
      formatDelta,
      get filePath() {
        return activeAnimationPath() || props.path
      },
      get keyframeFormatConfirmOpen() {
        return keyframeFormatConfirmOpen()
      },
      onAnimateSeek,
      addAnimateKeyframeAtTime,
      onAnimateSelectKeyframe,
      onAnimateFocusKeyframe,
      onAnimateSelectPose,
      onAnimateMoveKeyframe,
      selectBoneByName: options.selectBoneByName,
      onAnimateSelectMarker,
      onAnimateRemoveMarker,
      onAnimateSelectEvent,
      clearSelectedAnimateEvent,
      onAnimateMoveEvent,
      onAnimateAddEvent,
      onAnimateRemoveEvent,
      updateTimelineZoom,
      toggleTimelinePoseRows,
      toggleTimelineEventRows,
      onAnimateScrubStart,
      onAnimateScrubEnd,
      clearSelectedKeyframe,
      updateSelectedBoneRelativeTo,
      updateSelectedKeyframeObjectField,
      onAnimateSelectKeyframeChannel,
      onAnimateSelectKeyframeFormat,
      onAnimateSelectKeyframeSide,
      onAnimateDeleteSelectedChannel,
      onAnimateAddBone,
      onAnimateRemoveAnimationBone,
      updateSelectedKeyframeSimpleAxis,
      updateSelectedKeyframeSimpleMolang,
      updateSelectedKeyframeSideAxis,
      updateSelectedKeyframeSideMolang,
      updateEventDraftField,
      updateEventDraftBoolean,
      commitAnimationEvent,
      duplicateSelectedAnimationEvent,
      removeSelectedAnimationEvent,
      onAnimateKeyframeFormatConfirm,
      onAnimateKeyframeFormatDialogOpenChange,
      navigateAnimateKeyframe
    },
    clips: {
      get animateStatus() {
        return animateStatus()
      },
      get diagnostics() {
        return animationDocument()?.diagnostics ?? []
      },
      get connectedAnimationPaths() {
        return connectedAnimationPaths()
      },
      get activeAnimationPath() {
        return activeAnimationPath()
      },
      get animationDocument() {
        return animationDocument()
      },
      get animationImportPath() {
        return animationImportPath()
      },
      setAnimationImportPath: (value: string | null) => {
        writeAnimationImportPath(value)
      },
      get animationIds() {
        return animationIds()
      },
      get selectedAnimation() {
        return selectedAnimation()
      },
      get activeAnimateClip() {
        return activeAnimateClip()
      },
      get animationDirty() {
        return animationDirty()
      },
      get clipOptionsOpen() {
        return clipOptionsOpen()
      },
      setClipOptionsOpen: (value: boolean) => {
        writeClipOptionsOpen(value)
      },
      get clipOptionsTarget() {
        return clipOptionsTarget()
      },
      get clipOptionsClip() {
        return clipOptionsClip()
      },
      get clipOptionsMinimumLength() {
        return clipOptionsMinimumLength()
      },
      shortClipLabel,
      selectAnimationFile,
      importAnimationFile,
      createAnimationClip,
      duplicateAnimationClip,
      deleteAnimationClip,
      onAnimateClipChange,
      openClipOptions,
      applyClipOptions
    },
    playback: {
      /** The clips the timeline plays, paused ones included. */
      get playingAnimationIds() {
        return playingAnimationIds()
      },
      get animatePlaybackSpeed() {
        return animatePlaybackSpeed()
      },
      get animatePlaying() {
        return animatePlaying()
      },
      get timelinePlayhead() {
        return timelinePlayhead()
      },
      get onionEnabled() {
        return onionEnabled()
      },
      get onionMode() {
        return onionMode()
      },
      get onionOpacity() {
        return onionOpacity()
      },
      get onionKeyedBonesOnly() {
        return onionKeyedBonesOnly()
      },
      setOnionEnabled: (value: boolean) => {
        writeOnionEnabled(value)
      },
      setOnionMode: (value: OnionMode) => {
        writeOnionMode(value)
      },
      setOnionOpacity: (value: number) => {
        writeOnionOpacity(value)
      },
      setOnionKeyedBonesOnly: (value: boolean) => {
        writeOnionKeyedBonesOnly(value)
      },
      isClipMarkedPlaying,
      isClipPaused,
      toggleClipPlaying,
      stopAnimationClip,
      setAnimatePlaybackSpeed
    },
    playingAnimationIds,
    setPlayingAnimationIds,
    animateTime,
    setAnimateTime,
    animateLength,
    setAnimatePoseTool,
    posedBoneNames,
    setPosedBoneNames,
    selectedKeyframeTime,
    setSelectedKeyframeTime,
    selectedKeyframeChannel,
    setSelectedKeyframeChannel,
    selectedAnimationMarker,
    setSelectedAnimationMarker,
    resolvedAnimateDuration,
    activeAnimateClip,
    animatePlaying,
    stopViewerAnimation,
    startAnimateTransport,
    stopAnimateTransport,
    stopSelectedAnimation,
    reloadViewerAnimations,
    onPreviewModelReady,
    preloadAnimationData,
    applyAnimationDocument,
    maybeApplyInitialAnimateMode,
    captureAnimationPoses,
    undoAnimation,
    redoAnimation,
    flushScrubSeekRaf,
    toggleAnimatePlayback,
    invalidateAnimationRequests: () => {
      // The shared player outlives requests: silence what the timeline was playing.
      previewRef()?.getEffects?.()?.stopSounds('editor')
      animationEdits.cancelPending()
      invalidateDiscovery()
      animateLoadRequest += 1
    },
    clearModelReadyReloadTimer: () => {
      if (modelReadyReloadTimer) {
        clearTimeout(modelReadyReloadTimer)
        modelReadyReloadTimer = null
      }
    },
    resetInitialAnimateApplied: () => {
      initialAnimateApplied = false
    }
  }
}

export type ModelAnimationBinding = ReturnType<typeof useModelAnimationBinding>

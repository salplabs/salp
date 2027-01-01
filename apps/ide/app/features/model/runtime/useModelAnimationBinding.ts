import { untrack } from '@solidjs/signals'
import { whenSettled as nextTick } from '~/runtime/settled'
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
    tool,
    bones,
    selectedBoneName,
    selectedBoneGroup,
    selectedCubeIndex,
    selectedLocatorName,
    activeGeometry,
    connectedAnimationPaths,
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
  const activeAnimationPath = options.activeAnimationPath
  const animationIds = options.animationIds
  const selectedAnimation = options.selectedAnimation
  const animateStatus = options.animateStatus
  const bindAnimationSource = options.bindAnimationSource
  const readAnimationSource = options.readAnimationSource

  function captureAnimationSource() {
    const context = props.context
    const path = props.path
    const resource = modelResource()
    const preferredGeometryId = activeGeometry()?.description.identifier ?? props.seedIdentifier
    const animationPath = activeAnimationPath[0]()
    return {
      context,
      path,
      preferredGeometryId,
      extraPaths: [props.animationPath, animationPath],
      existingPaths: [...connectedAnimationPaths[0]()],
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
      connectedAnimationPaths[1](paths)
    return paths
  }

  async function resolveConnectedAnimationPathsWithRetry(
    isCurrent = () => true
  ): Promise<string[]> {
    const source = captureAnimationSource()
    const request = animateLoadRequest
    const paths = await resolveConnectedAnimationPathsWithRetrySource(source)
    if (source.isCurrent() && request === animateLoadRequest && isCurrent())
      connectedAnimationPaths[1](paths)
    return paths
  }

  const previewRef = () => options.getPreviewPanel()

  const {
    timelineZoom,
    timelinePoseExpanded,
    timelineEventsExpanded,
    animationImportPath,
    playingAnimationIds,
    pausedAnimationIds,
    animateTime,
    animateLength,
    animatePlaybackSpeed,
    selectedKeyframeTime,
    selectedKeyframeChannel,
    selectedKeyframeSide,
    selectedKeyframeFormat,
    selectedAnimationMarker,
    keyframeFormatWarning,
    keyframeFormatConfirmOpen,
    pendingKeyframeFormatConversion,
    eventDraftTrack,
    eventDraftTime,
    eventDraftValue,
    selectedAnimateEvent,
    clipOptionsOpen,
    clipOptionsTarget
  } = createAnimationBindingState(storedModelView.animateTime)

  type EditTarget = {
    bone: string | null
    time: number | null
    channel: import('@salplabs/editor-model').AnimationTransformChannel
  }
  // Command selection is accepted before its native presentation is published.
  let editTarget: EditTarget = {
    bone: selectedBoneName[0](),
    time: selectedKeyframeTime[0](),
    channel: selectedKeyframeChannel[0]()
  }
  const snapshotEditTarget = () => ({ ...editTarget })
  const setEditTarget = (target: EditTarget) => {
    editTarget = target
  }
  createEffect(
    () => ({
      bone: selectedBoneName[0](),
      time: selectedKeyframeTime[0](),
      channel: selectedKeyframeChannel[0]()
    }),
    setEditTarget
  )

  const animationEdits = new AnimationEditingSession({
    capture: () => {
      const document = animationDocument[0]()
      if (!document) return null
      const path = activeAnimationPath[0]()
      const seed = props.path
      const context = props.context
      const resource = modelResource()
      const animationId = selectedAnimation[0]()
      return {
        document,
        animationId,
        isCurrent: () =>
          animationDocument[0]() === document &&
          activeAnimationPath[0]() === path &&
          props.path === seed &&
          props.context === context &&
          modelResource() === resource &&
          selectedAnimation[0]() === animationId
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
    animatePoseTool,
    posedBoneNames,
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
    onionMode,
    onionOpacity,
    onionKeyedBonesOnly,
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
    pausedAnimationIds,
    get modelResource() {
      return modelResource
    },
    get selectedAnimation() {
      return selectedAnimation
    },
    get animationDocument() {
      return animationDocument
    },
    get clipOptionsTarget() {
      return clipOptionsTarget
    },
    get bones() {
      return bones
    },
    get isElementLocked() {
      return isElementLocked
    },
    get selectedBoneName() {
      return selectedBoneName
    },
    get selectedKeyframeTime() {
      return selectedKeyframeTime
    },
    get selectedKeyframeChannel() {
      return selectedKeyframeChannel
    },
    get eventDraftValue() {
      return eventDraftValue
    },
    get selectedAnimationMarker() {
      return selectedAnimationMarker
    },
    get selectedAnimateEvent() {
      return selectedAnimateEvent
    },
    get eventDraftTrack() {
      return eventDraftTrack
    },
    get eventDraftTime() {
      return eventDraftTime
    },
    get onAnimateSeek() {
      return onAnimateSeek
    },
    get animateLength() {
      return animateLength
    },
    get sidePanel() {
      return sidePanel
    },
    get previewRef() {
      return previewRef
    },
    get animateTime() {
      return animateTime
    },
    get emitState() {
      return emitState
    },
    get selectedKeyframeSide() {
      return selectedKeyframeSide
    },
    get selectedKeyframeFormat() {
      return selectedKeyframeFormat
    },
    get keyframeFormatWarning() {
      return keyframeFormatWarning
    }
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

    get animationDocument() {
      return animationDocument
    },
    get props() {
      return props
    },
    get animateStatus() {
      return animateStatus
    },
    get stopViewerAnimation() {
      return stopViewerAnimation
    },
    get animatePlaybackSpeed() {
      return animatePlaybackSpeed
    },
    get activeGeometry() {
      return activeGeometry
    },
    get sidePanel() {
      return sidePanel
    },
    get animatePlaying() {
      return animatePlaying
    },
    get selectedAnimation() {
      return selectedAnimation
    },
    get playingAnimationIds() {
      return playingAnimationIds
    },
    get stopAnimateTransport() {
      return stopAnimateTransport
    },
    get emitState() {
      return emitState
    },
    get animateLength() {
      return animateLength
    },
    get clampAnimateTime() {
      return clampAnimateTime
    },
    get animateTime() {
      return animateTime
    },
    get pausedAnimationIds() {
      return pausedAnimationIds
    },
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
    get activeAnimationPath() {
      return activeAnimationPath
    },
    get connectedAnimationPaths() {
      return connectedAnimationPaths
    },
    get resolveConnectedAnimationPathsWithRetry() {
      return resolveConnectedAnimationPathsWithRetry
    },
    get resolveConnectedAnimationPaths() {
      return resolveConnectedAnimationPaths
    },
    get animationIds() {
      return animationIds
    },
    get readAnimationSource() {
      return readAnimationSource
    },
    get modelResource() {
      return modelResource
    },
    get posedBoneNames() {
      return posedBoneNames
    },
    get bindAnimationSource() {
      return bindAnimationSource
    },
    get selectedKeyframeTime() {
      return selectedKeyframeTime
    },
    get document() {
      return document
    }
  })

  function applyAnimationDocument(next: AnimationDocument) {
    const previous = animationDocument[0]()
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
      viewer.setAnimationPlaybackSpeed?.(animatePlaybackSpeed[0]())
      viewer.selectAnimation?.(selectedAnimation[0]())
    }
    options.applyAnimationEdit(next)
    if (!canPatch) void reloadViewerAnimations({ play: animatePlaying(), document: next })
    emitState()
  }

  async function selectAnimationFile(path: string) {
    const activeAnimationPathValue1 = activeAnimationPath[0]()
    if (!path || sameDocumentPath(path, activeAnimationPathValue1)) return
    const request = ++animateLoadRequest
    const source = captureAnimationSource()
    const isCurrent = () => request === animateLoadRequest && source.isCurrent()
    await readAnimationSource(path, isCurrent)
    if (!isCurrent()) return
    animationDocument[1](null)
    selectedAnimation[1](null)
    playingAnimationIds[1]([])
    pausedAnimationIds[1]([])
    stopAnimateTransport()
    emitState()
    await nextTick()
    await loadAnimateClips({ force: true, play: false })
  }

  /** Import all clips from another linked Bedrock animation file into the active file. */
  async function importAnimationFile() {
    const ctx = props.context
    const activePath = activeAnimationPath[0]()
    if (!ctx || !activePath) return
    const result = await animationEdits.importClips(async () => {
      const paths = await resolveConnectedAnimationPaths({ force: true })
      const candidates = paths.filter(path => !sameDocumentPath(path, activePath))
      const animationImportPathValue2 = animationImportPath[0]()
      const path =
        animationImportPathValue2 &&
        candidates.some(entry => sameDocumentPath(entry, animationImportPath[0]()!))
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
      animationIds[1](Object.keys(result.document.animations))
      selectedAnimation[1](result.selectedAnimation)
      animationImportPath[1](result.path)
    }
    animateStatus[1](result.message)
    emitState()
  }

  function maybeApplyInitialAnimateMode() {
    if (initialAnimateApplied || loading[0]()) return
    if (props.initialTool !== 'animate') return
    initialAnimateApplied = true
    openAnimatePanel()
  }

  /** Open the animate side panel (does not toggle closed if already open). */
  function openAnimatePanel() {
    if (props.animationPath) activeAnimationPath[1](props.animationPath)
    // Camera orbit must work immediately; pose tools are opted into with W/E/R.
    tool[1]('select')
    const selectedAnimationValue3 = selectedAnimation[0]()
    const resumeSelected =
      selectedAnimationValue3 != null && playingAnimationIds[0]().includes(selectedAnimationValue3)
    if (sidePanel[0]() === 'animate') {
      void loadAnimateClips({ force: true, play: resumeSelected }).then(() =>
        refreshAnimateOverlays()
      )
      emitState()
      return
    }
    sidePanel[1]('animate')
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
    tool[1]('select')
    const selectedAnimationValue4 = selectedAnimation[0]()
    void loadAnimateClips({
      force: true,
      play:
        selectedAnimationValue4 != null &&
        playingAnimationIds[0]().includes(selectedAnimationValue4)
    }).then(() => refreshAnimateOverlays())
  }

  // Every activation route (action bar, shared rail, mobile tab, session restore)
  // converges on layout state. Data is preloaded separately; this watcher only
  // attaches or detaches the preview presentation when that state changes.
  createEffect(
    () => [sidePanel[0](), loading[0]()] as const,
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
    get selectedKeyframeTime() {
      return selectedKeyframeTime
    },
    get selectedKeyframeChannel() {
      return selectedKeyframeChannel
    },
    get tool() {
      return tool
    },
    get animationDocument() {
      return animationDocument
    },
    get selectedAnimation() {
      return selectedAnimation
    },
    get posedBoneNames() {
      return posedBoneNames
    },
    get selectedBoneName() {
      return selectedBoneName
    },
    get animateStatus() {
      return animateStatus
    },
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    get animateTime() {
      return animateTime
    },
    get selectedAnimationMarker() {
      return selectedAnimationMarker
    },
    get animateLength() {
      return animateLength
    },
    get bones() {
      return bones
    }
  })

  const { commitAnimationEvent, removeSelectedAnimationEvent, duplicateSelectedAnimationEvent } =
    createAnimationEvents({
      get animationEdits() {
        return animationEdits
      },
      get eventDraftTrack() {
        return eventDraftTrack
      },
      get eventDraftTime() {
        return eventDraftTime
      },
      get eventDraftValue() {
        return eventDraftValue
      },
      get selectedAnimateEvent() {
        return selectedAnimateEvent
      },
      get animateStatus() {
        return animateStatus
      },
      get animateLength() {
        return animateLength
      },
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
    get selectedAnimation() {
      return selectedAnimation
    },
    get refreshAnimateOverlays() {
      return refreshAnimateOverlays
    },
    get clampAnimateTime() {
      return clampAnimateTime
    },
    get animateTime() {
      return animateTime
    },
    get posedBoneNames() {
      return posedBoneNames
    },
    get selectedKeyframeTime() {
      return selectedKeyframeTime
    },
    get emitState() {
      return emitState
    },
    get clearSelectedAnimateEvent() {
      return clearSelectedAnimateEvent
    },
    get selectedAnimationMarker() {
      return selectedAnimationMarker
    },
    get selectedKeyframeChannel() {
      return selectedKeyframeChannel
    },
    get animateChannelLanes() {
      return animateChannelLanes
    },
    get animationDocument() {
      return animationDocument
    },
    get bones() {
      return bones
    },
    get isElementLocked() {
      return isElementLocked
    },
    get animateStatus() {
      return animateStatus
    },
    get captureAnimationPoses() {
      return captureAnimationPoses
    },
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    get selectedBoneName() {
      return selectedBoneName
    },
    get animateLength() {
      return animateLength
    },
    get selectedKeyframeSide() {
      return selectedKeyframeSide
    },
    get selectBone() {
      return selectBone
    },
    get selectedBoneGroup() {
      return selectedBoneGroup
    },
    get selectedCubeIndex() {
      return selectedCubeIndex
    },
    get selectedLocatorName() {
      return selectedLocatorName
    },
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
    get animationDocument() {
      return animationDocument
    },
    get selectedAnimation() {
      return selectedAnimation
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
    get selectedKeyframeTime() {
      return selectedKeyframeTime
    },
    get animateTime() {
      return animateTime
    },
    get selectedAnimationMarker() {
      return selectedAnimationMarker
    },
    get emitState() {
      return emitState
    },
    get animateEvents() {
      return animateEvents
    },
    get selectAnimateEvent() {
      return selectAnimateEvent
    },
    get selectedAnimateEvent() {
      return selectedAnimateEvent
    },
    get eventDraftValue() {
      return eventDraftValue
    },
    get eventDraftTrack() {
      return eventDraftTrack
    },
    get eventDraftTime() {
      return eventDraftTime
    },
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
    get timelinePoseExpanded() {
      return timelinePoseExpanded
    },
    get persistModelEditLayout() {
      return persistModelEditLayout
    },
    get timelineEventsExpanded() {
      return timelineEventsExpanded
    },
    get timelineZoom() {
      return timelineZoom
    }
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
    get isElementLocked() {
      return isElementLocked
    },
    get selectedKeyframeChannel() {
      return selectedKeyframeChannel
    },
    get animateStatus() {
      return animateStatus
    },
    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    get selectedAnimationMarker() {
      return selectedAnimationMarker
    },
    get emitState() {
      return emitState
    },
    get keyframeFormatWarning() {
      return keyframeFormatWarning
    },
    get selectedKeyframeFormat() {
      return selectedKeyframeFormat
    },
    get onAnimateSeek() {
      return onAnimateSeek
    },
    get pendingKeyframeFormatConversion() {
      return pendingKeyframeFormatConversion
    },
    get keyframeFormatConfirmOpen() {
      return keyframeFormatConfirmOpen
    },
    get selectedKeyframeChannelDetail() {
      return selectedKeyframeChannelDetail
    },
    get selectedKeyframeSideDetail() {
      return selectedKeyframeSideDetail
    },
    get selectedKeyframeSide() {
      return selectedKeyframeSide
    },
    get selectedAnimateEvent() {
      return selectedAnimateEvent
    },
    get eventDraftValue() {
      return eventDraftValue
    },
    get posedBoneNames() {
      return posedBoneNames
    },
    get animateLength() {
      return animateLength
    },
    get previewRef() {
      return previewRef
    },

    get resolvedAnimateDuration() {
      return resolvedAnimateDuration
    },
    get animateTime() {
      return animateTime
    },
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
    get animationDocument() {
      return animationDocument
    },
    get selectedAnimation() {
      return selectedAnimation
    },
    get onAnimateClipChange() {
      return onAnimateClipChange
    },
    get clipOptionsTarget() {
      return clipOptionsTarget
    },
    get clipOptionsOpen() {
      return clipOptionsOpen
    },
    get copyRawAnimationValue() {
      return copyRawAnimationValue
    },
    get previewRef() {
      return previewRef
    },

    get applyAnimationDocument() {
      return applyAnimationDocument
    },
    get animationIds() {
      return animationIds
    },
    get animateLength() {
      return animateLength
    },
    get emitState() {
      return emitState
    },
    get uniqueAnimationId() {
      return uniqueAnimationId
    },
    get selectedKeyframeTime() {
      return selectedKeyframeTime
    },
    get playingAnimationIds() {
      return playingAnimationIds
    },
    get stopViewerAnimation() {
      return stopViewerAnimation
    },
    get pausedAnimationIds() {
      return pausedAnimationIds
    },
    get animatePlaybackSpeed() {
      return animatePlaybackSpeed
    },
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
    get posedBoneNames() {
      return posedBoneNames
    },
    get waitForPreviewViewer() {
      return waitForPreviewViewer
    },
    get reloadViewerAnimations() {
      return reloadViewerAnimations
    },
    get resolvedAnimateDuration() {
      return resolvedAnimateDuration
    },
    get animateTime() {
      return animateTime
    },
    get animateStatus() {
      return animateStatus
    },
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
        if (!loading[0]()) maybeApplyInitialAnimateMode()
      }),
    { defer: true }
  )

  async function toggleAnimatePlayback() {
    const id = selectedAnimation[0]()
    if (!id || !animationDocument[0]()) return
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
        return selectedAnimationMarker[0]()
      },
      get selectedPose() {
        return animateSelectedPose()
      },
      get selectedEvent() {
        return selectedAnimateEvent[0]()
      },
      get zoom() {
        return timelineZoom[0]()
      },
      get poseExpanded() {
        return timelinePoseExpanded[0]()
      },
      get eventsExpanded() {
        return timelineEventsExpanded[0]()
      },
      get selectedTime() {
        return selectedKeyframeTime[0]()
      },
      get selectedKeyframeDetail() {
        return selectedKeyframeDetail()
      },
      get selectedKeyframeChannel() {
        return selectedKeyframeChannel[0]()
      },
      get selectedKeyframeFormat() {
        return selectedKeyframeFormat[0]()
      },
      get keyframeFormatWarning() {
        return keyframeFormatWarning[0]()
      },
      get selectedKeyframeSide() {
        return selectedKeyframeSide[0]()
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
        return selectedBoneName[0]()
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
        return eventDraftTrack[0]()
      },
      get eventDraftTime() {
        return eventDraftTime[0]()
      },
      setEventDraftTime: (value: string) => {
        eventDraftTime[1](value)
      },
      get eventDraftValue() {
        return eventDraftValue[0]()
      },
      eventDraftField,
      eventDraftBoolean,
      setEventDraftTrack: (value: import('@salplabs/editor-model').AnimationEventTrackName) => {
        eventDraftTrack[1](value)
      },
      setEventDraftValue: (value: string) => {
        eventDraftValue[1](value)
      },
      formatDelta,
      get filePath() {
        return activeAnimationPath[0]() || props.path
      },
      get keyframeFormatConfirmOpen() {
        return keyframeFormatConfirmOpen[0]()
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
        return animateStatus[0]()
      },
      get diagnostics() {
        return animationDocument[0]()?.diagnostics ?? []
      },
      get connectedAnimationPaths() {
        return connectedAnimationPaths[0]()
      },
      get activeAnimationPath() {
        return activeAnimationPath[0]()
      },
      get animationDocument() {
        return animationDocument[0]()
      },
      get animationImportPath() {
        return animationImportPath[0]()
      },
      setAnimationImportPath: (value: string | null) => {
        animationImportPath[1](value)
      },
      get animationIds() {
        return animationIds[0]()
      },
      get selectedAnimation() {
        return selectedAnimation[0]()
      },
      get activeAnimateClip() {
        return activeAnimateClip()
      },
      get animationDirty() {
        return animationDirty()
      },
      get clipOptionsOpen() {
        return clipOptionsOpen[0]()
      },
      setClipOptionsOpen: (value: boolean) => {
        clipOptionsOpen[1](value)
      },
      get clipOptionsTarget() {
        return clipOptionsTarget[0]()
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
        return playingAnimationIds[0]()
      },
      get animatePlaybackSpeed() {
        return animatePlaybackSpeed[0]()
      },
      get animatePlaying() {
        return animatePlaying()
      },
      get timelinePlayhead() {
        return timelinePlayhead()
      },
      get onionEnabled() {
        return onionEnabled[0]()
      },
      get onionMode() {
        return onionMode[0]()
      },
      get onionOpacity() {
        return onionOpacity[0]()
      },
      get onionKeyedBonesOnly() {
        return onionKeyedBonesOnly[0]()
      },
      setOnionEnabled: (value: boolean) => {
        onionEnabled[1](value)
      },
      setOnionMode: (value: OnionMode) => {
        onionMode[1](value)
      },
      setOnionOpacity: (value: number) => {
        onionOpacity[1](value)
      },
      setOnionKeyedBonesOnly: (value: boolean) => {
        onionKeyedBonesOnly[1](value)
      },
      isClipMarkedPlaying,
      isClipPaused,
      toggleClipPlaying,
      stopAnimationClip,
      setAnimatePlaybackSpeed
    },
    playingAnimationIds,
    animateTime,
    animateLength,
    animatePoseTool,
    posedBoneNames,
    selectedKeyframeTime,
    selectedKeyframeChannel,
    selectedAnimationMarker,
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

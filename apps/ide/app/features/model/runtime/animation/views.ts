import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { ActiveClip } from './activeClip'
import type { AnimationClips } from './clips'
import type { AnimationClock } from './clock'
import type { AnimationDiscovery } from './discovery'
import type { AnimationEvents } from './events'
import type { KeyCommands } from './keyCommands'
import type { KeySelection } from './keySelection'
import type { KeyValues } from './keyValues'
import type { OnionSkin } from './onionSkin'
import type { AnimationPoses } from './poses'
import type { Seeking } from './seeking'
import type { TimelineLayout } from './timelineLayout'
import type { AnimationTransport } from './useAnimationTransport'

function formatDelta(delta: readonly number[] | null): string {
  if (!delta) return '—'
  return delta.map(value => (Math.abs(value) < 1e-6 ? '0' : value.toFixed(2))).join(', ')
}

/** What the timeline and the inspector of a key show and do. */
export function timelineView(
  options: Pick<
    ModelAnimationBindingOptions,
    | 'activeAnimationPath'
    | 'props'
    | 'selectedBoneName'
    | 'currentElementLocked'
    | 'selectBoneByName'
  >,
  {
    active,
    clock,
    keys,
    transport,
    seeking,
    layout,
    events,
    poses,
    keyCommands,
    keyValues
  }: {
    active: ActiveClip
    clock: AnimationClock
    keys: KeySelection
    transport: AnimationTransport
    seeking: Seeking
    layout: TimelineLayout
    events: AnimationEvents
    poses: AnimationPoses
    keyCommands: KeyCommands
    keyValues: KeyValues
  }
) {
  return {
    get hasActiveClip() {
      return !!active.clip()
    },
    get duration() {
      return clock.duration()
    },
    get currentTime() {
      return transport.timelinePlayhead()
    },
    get filePath() {
      return options.activeAnimationPath() || options.props.path
    },
    get selectedBoneName() {
      return options.selectedBoneName()
    },
    get currentElementLocked() {
      return options.currentElementLocked()
    },
    selectBoneByName: options.selectBoneByName,

    // Rows
    get keyframeTimes() {
      return active.keyframeTimes()
    },
    get channelLanes() {
      return active.channelLanes()
    },
    get poseDetails() {
      return active.poseDetails()
    },
    get animationBones() {
      return active.boneOptions()
    },
    get eventTimes() {
      return active.eventTimes()
    },
    get eventRows() {
      return active.eventRows()
    },
    get zoom() {
      return layout.zoom()
    },
    updateTimelineZoom: layout.setZoom,
    get poseExpanded() {
      return layout.poseExpanded()
    },
    toggleTimelinePoseRows: layout.togglePose,
    get eventsExpanded() {
      return layout.eventsExpanded()
    },
    toggleTimelineEventRows: layout.toggleEvents,

    // Playhead
    onAnimateSeek: seeking.seek,
    onAnimateScrubStart: seeking.startScrub,
    onAnimateScrubEnd: seeking.endScrub,

    // Selected key
    get selectedMarker() {
      return keys.marker()
    },
    get selectedPose() {
      return keys.pose()
    },
    get selectedTime() {
      return keys.time()
    },
    get selectedKeyframeDetail() {
      return keys.channelDetails()
    },
    get selectedKeyframeDelta() {
      return keys.delta()
    },
    formatDelta,
    get selectedKeyframeChannel() {
      return keys.channel()
    },
    get selectedKeyframeChannelDetail() {
      return keys.channelDetail()
    },
    get selectedKeyframeSide() {
      return keys.side()
    },
    get selectedKeyframeSideDetail() {
      return keys.sideDetail()
    },
    get selectedKeyframeSideEval() {
      return keys.sidePreview()
    },
    get selectedBoneRelativeTo() {
      return keys.boneRelativeTo()
    },
    onAnimateSelectKeyframe: keyCommands.selectKey,
    onAnimateFocusKeyframe: keyCommands.focusKey,
    onAnimateSelectPose: keyCommands.selectPose,
    onAnimateSelectMarker: keyCommands.selectMarker,
    onAnimateSelectKeyframeChannel: keyCommands.selectChannel,
    onAnimateSelectKeyframeSide: keyCommands.selectSide,
    clearSelectedKeyframe: keyCommands.clearKey,
    navigateAnimateKeyframe: keyCommands.selectNeighbor,

    // Changes to keys
    addAnimateKeyframeAtTime: poses.addKeyAt,
    onAnimateMoveKeyframe: keyCommands.moveKeys,
    onAnimateRemoveMarker: keyCommands.removeMarker,
    onAnimateAddBone: keyCommands.addBone,
    onAnimateRemoveAnimationBone: keyCommands.removeBone,
    onAnimateDeleteSelectedChannel: keyValues.removeChannel,
    updateSelectedKeyframeSimpleAxis: keyValues.setAxis,
    updateSelectedKeyframeSimpleMolang: keyValues.setMolang,
    updateSelectedKeyframeSideAxis: keyValues.setSideAxis,
    updateSelectedKeyframeSideMolang: keyValues.setSideMolang,
    updateSelectedKeyframeObjectField: keyValues.setObjectField,
    updateSelectedBoneRelativeTo: keyValues.setBoneRelativeTo,

    // Format of the selected key
    get selectedKeyframeFormat() {
      return keys.format()
    },
    get keyframeFormatWarning() {
      return keys.formatWarning()
    },
    onAnimateSelectKeyframeFormat: keyValues.selectFormat,
    get keyframeFormatConfirmOpen() {
      return keyValues.pendingConversion() !== null
    },
    onAnimateKeyframeFormatConfirm: keyValues.confirmConversion,
    onAnimateKeyframeFormatDialogOpenChange(isOpen: boolean) {
      if (!isOpen) keyValues.cancelConversion()
    },

    // Events
    get selectedEvent() {
      return events.selected()
    },
    onAnimateSelectEvent: events.selectAt,
    clearSelectedAnimateEvent: events.clear,
    onAnimateAddEvent: events.add,
    onAnimateMoveEvent: events.move,
    onAnimateRemoveEvent: events.removeAt,
    get eventDraftTrack() {
      return events.draftTrack()
    },
    setEventDraftTrack: events.setDraftTrack,
    get eventDraftTime() {
      return events.draftTime()
    },
    setEventDraftTime: events.setDraftTime,
    get eventDraftValue() {
      return events.draftValue()
    },
    setEventDraftValue: events.setDraftValue,
    eventDraftField: events.draftField,
    updateEventDraftField: events.setDraftField,
    eventDraftBoolean: events.draftFlag,
    updateEventDraftBoolean: events.setDraftFlag,
    commitAnimationEvent: events.commit,
    duplicateSelectedAnimationEvent: events.duplicateSelected,
    removeSelectedAnimationEvent: events.removeSelected
  }
}

/** What the list of clips shows and does. */
export function clipsView(
  options: Pick<
    ModelAnimationBindingOptions,
    | 'animateStatus'
    | 'animationDocument'
    | 'connectedAnimationPaths'
    | 'activeAnimationPath'
    | 'modelResource'
    | 'selectedAnimation'
  >,
  {
    active,
    discovery,
    clips
  }: { active: ActiveClip; discovery: AnimationDiscovery; clips: AnimationClips }
) {
  return {
    get animateStatus() {
      return options.animateStatus()
    },
    get diagnostics() {
      return options.animationDocument()?.diagnostics ?? []
    },
    get connectedAnimationPaths() {
      return options.connectedAnimationPaths()
    },
    get activeAnimationPath() {
      return options.activeAnimationPath()
    },
    selectAnimationFile: discovery.selectFile,
    get animationDocument() {
      return options.animationDocument()
    },
    get animationDirty() {
      return options.modelResource()?.value.value?.animationDirty ?? false
    },
    get animationIds() {
      return clips.ids()
    },
    get selectedAnimation() {
      return options.selectedAnimation()
    },
    get activeAnimateClip() {
      return active.clip()
    },
    shortClipLabel: (id: string) => id.replace(/^animation\./, ''),
    onAnimateClipChange: clips.selectClip,
    createAnimationClip: clips.create,
    duplicateAnimationClip: clips.duplicate,
    deleteAnimationClip: clips.remove,
    get animationImportPath() {
      return clips.importPath()
    },
    setAnimationImportPath: clips.setImportPath,
    importAnimationFile: clips.importFile,
    get clipOptionsOpen() {
      return clips.optionsOpen()
    },
    setClipOptionsOpen: clips.setOptionsOpen,
    get clipOptionsTarget() {
      return clips.optionsTarget()
    },
    get clipOptionsClip() {
      return clips.optionsClip()
    },
    get clipOptionsMinimumLength() {
      return clips.optionsMinimumLength()
    },
    openClipOptions: clips.openOptions,
    applyClipOptions: clips.applyOptions
  }
}

/** What plays, how fast, and the poses drawn around the playhead. */
export function playbackView({
  clock,
  onion,
  transport,
  clips
}: {
  clock: AnimationClock
  onion: OnionSkin
  transport: AnimationTransport
  clips: AnimationClips
}) {
  return {
    /** The clips the timeline plays, paused ones included. */
    get playingAnimationIds() {
      return clock.playingAnimationIds()
    },
    get animatePlaying() {
      return transport.animatePlaying()
    },
    get timelinePlayhead() {
      return transport.timelinePlayhead()
    },
    isClipMarkedPlaying: transport.isClipMarkedPlaying,
    isClipPaused: transport.isClipPaused,
    toggleClipPlaying: (id: string) => void clips.togglePlaying(id),
    stopAnimationClip: transport.stopAnimationClip,
    get animatePlaybackSpeed() {
      return clock.playbackSpeed()
    },
    setAnimatePlaybackSpeed: clips.setPlaybackSpeed,
    get onionEnabled() {
      return onion.enabled()
    },
    setOnionEnabled: onion.setEnabled,
    get onionMode() {
      return onion.mode()
    },
    setOnionMode: onion.setMode,
    get onionOpacity() {
      return onion.opacity()
    },
    setOnionOpacity: onion.setOpacity,
    get onionKeyedBonesOnly() {
      return onion.keyedBonesOnly()
    },
    setOnionKeyedBonesOnly: onion.setKeyedBonesOnly
  }
}

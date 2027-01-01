import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import { createActiveClip } from './activeClip'
import { createAnimatePanel } from './animatePanel'
import { createAnimationDocument } from './animationDocument'
import { createAnimationClips } from './clips'
import { createAnimationClock } from './clock'
import { createAnimationDiscovery } from './discovery'
import { createAnimationEvents } from './events'
import { createKeyCommands } from './keyCommands'
import { createKeySelection } from './keySelection'
import { createKeyValues } from './keyValues'
import { createOnionSkin } from './onionSkin'
import { createAnimationPoses } from './poses'
import { createAnimationRequests } from './requests'
import { createSeeking } from './seeking'
import { createTimelineLayout } from './timelineLayout'
import { useAnimationTransport } from './useAnimationTransport'
import { createTimelineViewer } from './viewer'
import { createViewerClips } from './viewerClips'
import { clipsView, playbackView, timelineView } from './views'

/** Connects the parts of the Animate panel: clips, keys, events and their playback. */
export function useModelAnimationBinding(options: ModelAnimationBindingOptions) {
  const viewer = createTimelineViewer(options)
  const active = createActiveClip(options)
  const clock = createAnimationClock(options, { active })
  const keys = createKeySelection(options, { active, clock })
  const onion = createOnionSkin(options, { viewer, active, clock, keys })
  const transport = useAnimationTransport({
    selectedAnimation: options.selectedAnimation,
    playingAnimationIds: clock.playingAnimationIds,
    setPlayingAnimationIds: clock.setPlayingAnimationIds,
    pausedAnimationIds: clock.pausedAnimationIds,
    setPausedAnimationIds: clock.setPausedAnimationIds,
    animateTime: clock.animateTime,
    setAnimateTime: clock.setAnimateTime,
    setAnimateLength: clock.setAnimateLength,
    activeClip: active.clip,
    duration: clock.duration,
    getViewer: viewer.current,
    shouldRefreshOnTick: onion.enabled,
    onRefresh: onion.refresh,
    onChange: options.emitState
  })
  const seeking = createSeeking(options, { viewer, clock, keys, onion, transport })
  const requests = createAnimationRequests(options)
  const viewerClips = createViewerClips(options, { requests, viewer, clock, onion, transport })
  const discovery = createAnimationDiscovery(options, {
    requests,
    clock,
    keys,
    onion,
    transport,
    viewerClips
  })
  const animation = createAnimationDocument(options, { viewer, clock, transport, viewerClips })
  const events = createAnimationEvents(options, { active, clock, keys, seeking, animation })
  const poses = createAnimationPoses(options, { viewer, clock, keys, animation })
  const keyCommands = createKeyCommands(options, {
    active,
    clock,
    keys,
    onion,
    seeking,
    animation,
    events,
    poses
  })
  const keyValues = createKeyValues(options, { keys, seeking, animation })
  const clips = createAnimationClips(options, {
    viewer,
    clock,
    keys,
    onion,
    transport,
    viewerClips,
    discovery,
    animation,
    events
  })
  const layout = createTimelineLayout(options)
  const panel = createAnimatePanel(options, {
    viewer,
    clock,
    onion,
    transport,
    requests,
    discovery
  })

  return {
    timeline: timelineView(options, {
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
    }),
    clips: clipsView(options, { active, discovery, clips }),
    playback: playbackView({ clock, onion, transport, clips }),

    activeClip: active.clip,
    clock,
    keys,
    transport,
    capturePoses: poses.capture,
    applyDocument: animation.apply,
    selectedClip: animation.selected,
    replaceClip: animation.replaceClip,
    undo: () => animation.edits.undo(),
    redo: () => animation.edits.redo(),
    toggleSelected: clips.toggleSelected,
    reloadViewer: viewerClips.reload,
    onPreviewModelReady: discovery.onPreviewModelReady,
    preload: discovery.preload,
    applyInitialTool: panel.applyInitialTool,
    resetInitialTool: panel.resetInitialTool,
    /** Ignores the answers to everything asked so far, and ends the sounds of the timeline. */
    invalidateRequests() {
      // The player is shared with Play, so it outlives the requests.
      options.getPreviewPanel()?.getEffects?.()?.stopSounds('editor')
      animation.edits.cancelPending()
      discovery.invalidate()
    }
  }
}

export type ModelAnimationBinding = ReturnType<typeof useModelAnimationBinding>

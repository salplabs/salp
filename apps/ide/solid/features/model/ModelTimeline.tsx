import { merge, Show, untrack } from 'solid-js'
import { createDockPopover, DockPopover } from '@salpland/ui'
import {
  useAnimationTimeline,
  type AnimationTimelineInput
} from '../../../app/features/model/runtime/useAnimationTimeline'
import { ModelTimelineSurface } from './ModelTimelineSurface'
import { ModelKeyframeInspector } from './ModelKeyframeInspector'
import { ModelGraph } from './ModelGraph'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

/** Bedrock clips are commonly authored at 20 ticks per second. */
const TIMELINE_SNAP = 0.05
export function ModelTimeline(props: {
  api: ModelController
  /** The entity, whose effect names the keyframe inspector offers. */
  preview?: ModelPreviewController
}) {
  const t = untrack(() => props.api.animationTimeline)
  const input = merge(t, {
    get selectedBone() {
      return t.selectedBoneName
    }
  }) as AnimationTimelineInput
  const controller = useAnimationTimeline(input, (event, ...args) => {
    const methods = {
      seek: t.onAnimateSeek,
      'add-keyframe': t.addAnimateKeyframeAtTime,
      'select-keyframe': t.onAnimateSelectKeyframe,
      'focus-keyframe': t.onAnimateFocusKeyframe,
      'move-keyframe': t.onAnimateMoveKeyframe,
      'select-bone': t.selectBoneByName,
      'select-marker': t.onAnimateSelectMarker,
      'remove-marker': t.onAnimateRemoveMarker,
      'select-pose': t.onAnimateSelectPose,
      'select-event': t.onAnimateSelectEvent,
      'move-event': t.onAnimateMoveEvent,
      'add-event': t.onAnimateAddEvent,
      'remove-event': t.onAnimateRemoveEvent,
      'update:zoom': t.updateTimelineZoom,
      'toggle-pose': t.toggleTimelinePoseRows,
      'toggle-events': t.toggleTimelineEventRows,
      'scrub-start': t.onAnimateScrubStart,
      'scrub-end': t.onAnimateScrubEnd
    }
    const callback = Reflect.get(methods, event)
    if (typeof callback === 'function') Reflect.apply(callback, t, args)
  })
  const clips = () => props.api.animationClips
  // The picked keyframe or event edits in a panel beside it, not in a column of the dock.
  const popover = createDockPopover({
    pick: () =>
      t.selectedEvent
        ? `event:${t.selectedEvent.track}:${t.selectedEvent.time}`
        : t.selectedTime !== null
          ? `key:${t.selectedBoneName}:${t.selectedKeyframeChannel}:${t.selectedTime}`
          : null,
    selected: '[data-marker-id][aria-pressed="true"], [data-keyframe][data-selected]',
    pickable: '[data-marker-id], [data-keyframe]'
  })
  return (
    <div ref={popover.root} class="flex min-h-0 min-w-0 flex-1" onClick={popover.onClick}>
      <Show
        when={t.hasActiveClip}
        fallback={
          <div class="flex min-h-20 flex-1 items-center justify-center p-4 text-center">
            <p class="text-2xs text-[var(--salp-text-muted)]">
              {clips().animationIds.length
                ? 'Select a clip to edit its timeline.'
                : 'Create a clip to start a timeline.'}
            </p>
          </div>
        }
      >
        <div class="flex min-h-0 min-w-0 flex-1 flex-col">
          <Show
            when={props.api.timelineView[0]() === 'dope'}
            fallback={<ModelGraph api={props.api} />}
          >
            <ModelTimelineSurface
              duration={t.duration}
              currentTime={t.currentTime}
              tracks={controller.rows().tracks}
              overviewMarkers={controller.rows().overview}
              insertionLimit={1.5}
              snapStep={TIMELINE_SNAP}
              groups={controller.rows().groups}
              zoom={t.zoom}
              ref={value => {
                controller.surfaceRef[1](value)
              }}
              onSeek={time => t.onAnimateSeek(time)}
              onSelectMarker={controller.onSelectMarker}
              onMoveMarker={controller.onMoveMarker}
              onAddMarker={controller.onAddMarker}
              onRemoveMarker={value => {
                const target = controller.rows().targets.get(value.markerId)
                if (target?.kind === 'event')
                  t.onAnimateRemoveEvent({ track: target.track, time: target.time })
                else if (target?.kind === 'channel')
                  t.onAnimateRemoveMarker({
                    channel: target.channel,
                    time: target.time,
                    bones: target.bones
                  })
              }}
              onSelectTrack={controller.onSelectTrack}
              onToggleGroup={controller.onToggleGroup}
              onZoom={zoom => t.updateTimelineZoom(zoom)}
              onScrubStart={controller.onScrubStart}
              onScrubEnd={() => t.onAnimateScrubEnd()}
              onKeyDown={controller.onRootKeydown}
            />
          </Show>
        </div>
        <Show when={t.selectedTime !== null || t.selectedEvent}>
          <DockPopover popover={popover} ariaLabel="Keyframe editor">
            <ModelKeyframeInspector
              api={props.api}
              preview={props.preview}
              poseDetailsAt={controller.poseDetailsAt}
            />
          </DockPopover>
        </Show>
      </Show>
    </div>
  )
}

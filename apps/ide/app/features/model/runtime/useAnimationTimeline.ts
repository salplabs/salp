import { untrack } from '@solidjs/signals'
import { createMemo as computed, createSignal as ref, createEffect } from '@solidjs/signals'

import {
  timelinePopoverKey,
  timelineTimesEqual,
  type AnimationChannelLane,
  type AnimationTransformChannel
} from '@salplabs/editor-model'
import type {
  TimelineMarkerMove,
  TimelineMarkerSelection,
  TimelineSurfaceGroup,
  TimelineSurfaceMarker,
  TimelineSurfaceTrack
} from '../../timeline/timelineContracts'

type TimelineEventRow = {
  name: string
  times: number[]
}

export type TimelinePoseDetail = {
  bone: string
  time: number
  channels: string[]
  preferredChannel?: AnimationTransformChannel
  channel?: AnimationTransformChannel
  locked?: boolean
}

type TimelineTransformMarker = {
  channel: AnimationTransformChannel
  time: number
  bones: string[]
}

export type AnimationTimelineInput = {
  duration: number
  currentTime: number
  keyframeTimes: number[]
  channelLanes?: AnimationChannelLane[]
  eventTimes?: number[]
  eventRows?: TimelineEventRow[]
  poseDetails?: TimelinePoseDetail[]
  selectedMarker?: TimelineTransformMarker | null
  selectedPose?: { bone: string; time: number; channel?: AnimationTransformChannel } | null
  selectedEvent?: { track: string; time: number } | null
  zoom?: number
  poseExpanded?: boolean
  eventsExpanded?: boolean
  selectedTime?: number | null
  /** Bone selected in the outliner/viewport; its timeline row is highlighted. */
  selectedBone?: string | null
}

/** One animated bone with the stamps it is keyed at. */
type TimelineBoneRow = {
  bone: string
  locked: boolean
  keys: Array<{ time: number; channels: string[] }>
}
type AnimationTimelineProps = Readonly<AnimationTimelineInput>
type AnimationTimelineEmits = {
  seek: [time: number]
  'add-keyframe': [time: number]
  'select-keyframe': [time: number | null]
  'focus-keyframe': [time: number]
  /** `bones` limits the move to those bones' keys (per-bone rows). */
  'move-keyframe': [payload: { from: number; to: number; bones?: string[] }]
  'select-bone': [bone: string]
  'select-marker': [marker: TimelineTransformMarker | null]
  'remove-marker': [marker: TimelineTransformMarker]
  'select-pose': [payload: { bone: string; time: number; channel?: AnimationTransformChannel }]
  'select-event': [payload: { track: string; time: number }]
  'move-event': [payload: { track: string; from: number; to: number }]
  'add-event': [payload: { track: string; time: number }]
  'remove-event': [payload: { track: string; time: number }]
  'update:zoom': [zoom: number]
  'toggle-pose': []
  'toggle-events': []
  'scrub-start': []
  'scrub-end': []
}
export function useAnimationTimeline(
  props: AnimationTimelineProps,
  emit: import('./runtime').Emit<AnimationTimelineEmits>
) {
  const surfaceRef = ref<{
    scrollTimeIntoView(time: number, options?: unknown): void
  } | null>(null)
  const bonesExpanded = ref(true)

  /** Animated bones in authored order, each with its keyed stamps. */
  const boneRows = computed<TimelineBoneRow[]>(() => {
    const rows = new Map<string, TimelineBoneRow>()
    for (const detail of props.poseDetails ?? []) {
      const row = rows.get(detail.bone) ?? { bone: detail.bone, locked: false, keys: [] }
      row.locked ||= detail.locked === true
      row.keys.push({ time: detail.time, channels: detail.channels })
      rows.set(detail.bone, row)
    }
    for (const row of rows.values()) row.keys.sort((a, b) => a.time - b.time)
    return [...rows.values()]
  })
  function timesEqual(a: number, b: number): boolean {
    return timelineTimesEqual(a, b)
  }

  function isSelected(time: number): boolean {
    return props.selectedTime != null && timesEqual(props.selectedTime, time)
  }

  function isSelectedChannel(channel: AnimationTransformChannel, time: number): boolean {
    if (props.selectedMarker) {
      return timesEqual(props.selectedMarker.time, time) && props.selectedMarker.channel === channel
    }
    if (!isSelected(time)) return false
    const selectedChannel = props.selectedPose?.channel
    return selectedChannel == null || selectedChannel === channel
  }

  function isEventTime(time: number): boolean {
    return props.eventTimes?.some(eventTime => timesEqual(eventTime, time)) ?? false
  }

  function isSelectedEvent(track: string, time: number): boolean {
    return props.selectedEvent?.track === track && timesEqual(props.selectedEvent.time, time)
  }

  function channelMarkerKey(channel: AnimationTransformChannel, time: number): string {
    return `cluster:${channel}:${time}`
  }

  function poseDetailsAt(time: number): TimelinePoseDetail[] {
    return props.poseDetails?.filter(detail => timesEqual(detail.time, time)) ?? []
  }

  function poseDetailsForChannelAt(
    time: number,
    channel: AnimationTransformChannel
  ): TimelinePoseDetail[] {
    return poseDetailsAt(time).filter(detail => detail.channels.includes(channel))
  }

  function openPoseOverview(time: number, reference: HTMLElement | null) {
    if (!reference) return
    const details = poseDetailsAt(time)
    const selected = details.find(detail => !detail.locked) ?? details[0]
    if (!selected) return
    const channel = selected.channels.find(
      value => value === 'position' || value === 'rotation' || value === 'scale'
    ) as AnimationTransformChannel | undefined
    if (!channel) return
    emit('select-marker', null)
    emit('select-pose', { bone: selected.bone, time, channel })
    emit('focus-keyframe', time)
  }

  function openPoseCluster(
    channel: AnimationTransformChannel,
    time: number,
    reference: HTMLElement | null
  ) {
    if (!reference) return
    const marker = props.channelLanes
      ?.find(lane => lane.channel === channel)
      ?.markers.find(entry => timesEqual(entry.time, time))
    const details = poseDetailsForChannelAt(time, channel)
    const selected = details.find(detail => !detail.locked) ?? details[0]
    if (!selected) return
    const bones = marker?.bones ?? details.map(detail => detail.bone)
    emit('select-marker', { channel, time, bones: [...bones] })
    emit('select-pose', { bone: selected.bone, time, channel })
    emit('focus-keyframe', time)
  }

  function openPosePopover(bone: string, time: number, channel: AnimationTransformChannel) {
    const marker = props.channelLanes
      ?.find(lane => lane.channel === channel)
      ?.markers.find(entry => timesEqual(entry.time, time))
    emit(
      'select-marker',
      marker ? { channel, time, bones: [...marker.bones] } : { channel, time, bones: [bone] }
    )
    emit('select-pose', { bone, time, channel })
  }

  function boneMarkerKey(bone: string, time: number): string {
    return `bone:${bone}\u0000${time}`
  }

  /** Open the keyframe editor for one bone's key from its timeline row. */
  function openBoneKeyframe(bone: string, time: number) {
    emit('select-marker', null)
    emit('select-pose', { bone, time })
    emit('focus-keyframe', time)
  }

  function isSelectedBoneKey(bone: string, time: number): boolean {
    const pose = props.selectedPose
    return pose != null && pose.bone === bone && timesEqual(pose.time, time)
  }

  function selectEventPopover(track: string, time: number, reference: HTMLElement | null) {
    if (!reference) return
    emit('select-event', { track, time })
  }

  function eventKey(track: string, time: number): string {
    return timelinePopoverKey({ kind: 'event', track, time })
  }

  function onRootKeydown(event: KeyboardEvent) {
    if (
      (event.target as HTMLElement | null)?.closest(
        'input, textarea, select, [contenteditable="true"]'
      )
    )
      return
    if (props.selectedEvent) {
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault()
        event.stopPropagation()
        emit('remove-event', props.selectedEvent)
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      emit('select-keyframe', null)
      return
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (!props.selectedMarker) return
      event.preventDefault()
      event.stopPropagation()
      emit('remove-marker', props.selectedMarker)
    }
  }

  createEffect(
    () => props.selectedTime,
    time =>
      untrack(() => {
        if (time != null && (props.zoom ?? 1) > 1.01)
          void surfaceRef[0]()?.scrollTimeIntoView(time, 'smooth')
      }),
    { defer: true }
  )

  type MarkerTarget =
    | { kind: 'overview'; time: number }
    | { kind: 'channel'; channel: AnimationTransformChannel; time: number; bones: string[] }
    | { kind: 'bone'; bone: string; time: number }
    | { kind: 'event'; track: string; time: number }

  const rows = computed(() => {
    const targets = new Map<string, MarkerTarget>()
    const marker = (
      id: string,
      target: MarkerTarget,
      appearance: Omit<TimelineSurfaceMarker, 'id' | 'time'>
    ): TimelineSurfaceMarker => {
      targets.set(id, target)
      return { id, time: target.time, ...appearance }
    }
    const tracks: TimelineSurfaceTrack[] = [
      ...(props.channelLanes ?? []).map(lane => ({
        id: `channel:${lane.channel}`,
        label: lane.label,
        group: 'channels',
        markers: lane.markers.map(entry =>
          marker(
            channelMarkerKey(lane.channel, entry.time),
            { kind: 'channel', channel: lane.channel, ...entry },
            {
              shape:
                lane.channel === 'position'
                  ? 'square'
                  : lane.channel === 'rotation'
                    ? 'triangle'
                    : 'circle',
              color:
                lane.channel === 'position'
                  ? 'info'
                  : lane.channel === 'rotation'
                    ? 'warning'
                    : 'success',
              selected: isSelectedChannel(lane.channel, entry.time),
              previewGroup: 'pose',
              label: `${lane.label} · ${entry.bones.length} bone${entry.bones.length === 1 ? '' : 's'} · ${entry.time}s`
            }
          )
        )
      })),
      ...boneRows().map(row => ({
        id: `bone:${row.bone}`,
        label: row.bone,
        group: 'bones',
        selectable: true,
        selected: props.selectedBone === row.bone,
        icon: row.locked ? 'i-lucide-lock' : 'i-lucide-bone',
        markers: row.keys.map(key =>
          marker(
            boneMarkerKey(row.bone, key.time),
            { kind: 'bone', bone: row.bone, time: key.time },
            {
              selected: isSelectedBoneKey(row.bone, key.time),
              disabled: row.locked,
              previewGroup: `bone:${row.bone}`,
              color:
                key.channels.length !== 1
                  ? 'neutral'
                  : key.channels[0] === 'position'
                    ? 'info'
                    : key.channels[0] === 'rotation'
                      ? 'warning'
                      : 'success',
              label: `${row.bone} · ${key.channels.join(', ')} · ${key.time}s — drag to retime`
            }
          )
        )
      })),
      ...(props.eventRows ?? []).map(row => ({
        id: `event:${row.name}`,
        label:
          row.name === 'particle_effects'
            ? 'Particles'
            : row.name === 'sound_effects'
              ? 'Sounds'
              : 'Timeline',
        group: 'events',
        icon:
          row.name === 'sound_effects'
            ? 'i-lucide-volume-2'
            : row.name === 'particle_effects'
              ? 'i-lucide-sparkles'
              : 'i-lucide-flag',
        markers: row.times.map(time =>
          marker(
            eventKey(row.name, time),
            { kind: 'event', track: row.name, time },
            {
              kind: 'event',
              selected: isSelectedEvent(row.name, time),
              color:
                row.name === 'sound_effects'
                  ? 'info'
                  : row.name === 'particle_effects'
                    ? 'success'
                    : 'secondary',
              label: `${row.name} · ${time.toFixed(2)}s`
            }
          )
        )
      }))
    ]
    const overview = props.keyframeTimes.map(time =>
      marker(
        `overview:${time}`,
        { kind: 'overview', time },
        {
          selected: isSelected(time),
          color: isSelected(time) ? 'primary' : isEventTime(time) ? 'info' : 'warning',
          previewGroup: 'pose',
          label: `${isEventTime(time) ? 'Event · ' : ''}${time}s`
        }
      )
    )
    const groups: TimelineSurfaceGroup[] = [
      { id: 'channels', label: 'Transform channels', expanded: props.poseExpanded !== false },
      { id: 'bones', label: 'Bones', expanded: bonesExpanded[0]() },
      {
        id: 'events',
        label: 'Event tracks',
        expanded: props.eventsExpanded !== false,
        count: (props.eventRows ?? []).reduce((count, row) => count + row.times.length, 0)
      }
    ].filter(group => tracks.some(track => track.group === group.id))
    return { tracks, overview, groups, targets }
  })

  function onSelectMarker({ markerId, element }: TimelineMarkerSelection) {
    const target = rows().targets.get(markerId)
    if (!target) return
    if (target.kind === 'event') selectEventPopover(target.track, target.time, element)
    else if (target.kind === 'bone') openBoneKeyframe(target.bone, target.time)
    else if (target.kind === 'overview') openPoseOverview(target.time, element)
    else if (target.bones.length === 1)
      openPosePopover(target.bones[0]!, target.time, target.channel)
    else openPoseCluster(target.channel, target.time, element)
  }
  function onMoveMarker({ markerId, from, to }: TimelineMarkerMove) {
    const target = rows().targets.get(markerId)
    if (!target) return
    if (target.kind === 'event') emit('move-event', { track: target.track, from, to })
    else
      emit(
        'move-keyframe',
        target.kind === 'bone' ? { from, to, bones: [target.bone] } : { from, to }
      )
  }
  function onAddMarker({ trackId, time }: { trackId: string; time: number }) {
    if (trackId.startsWith('event:'))
      emit('add-event', { track: trackId.slice(6), time: Math.min(props.duration, time) })
    else emit('add-keyframe', time)
  }
  function onSelectTrack(trackId: string) {
    if (trackId.startsWith('bone:')) emit('select-bone', trackId.slice(5))
  }
  function onToggleGroup(groupId: string) {
    if (groupId === 'bones') bonesExpanded[1](!bonesExpanded[0]())
    else if (groupId === 'channels') emit('toggle-pose')
    else emit('toggle-events')
  }
  function onScrubStart(markerId?: string) {
    if (!markerId) emit('select-keyframe', null)
    emit('scrub-start')
  }

  return {
    surfaceRef,
    rows,
    poseDetailsAt,
    onRootKeydown,
    onSelectMarker,
    onMoveMarker,
    onAddMarker,
    onSelectTrack,
    onToggleGroup,
    onScrubStart
  }
}

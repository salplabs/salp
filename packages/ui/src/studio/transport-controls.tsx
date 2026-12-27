import { Show } from 'solid-js'
import { ToolbarButton, ToolbarToggleButton } from '../toolbar'
import { Badge } from '../primitives'

export type TransportControlsProps = {
  playing: boolean
  onTogglePlay(): void
  onStop?(): void
  onPrevious?(): void
  onNext?(): void
  /** Shows a loop toggle when provided. */
  loop?: boolean
  onLoopChange?(value: boolean): void
  /** Noun used in accessible names, for example `animation` → `Play animation`. */
  subject?: string
  /** What previous/next jump between, for example `event` → `Next event`; defaults to `keyframe`. */
  marker?: string
  disabled?: boolean
  class?: string
}

/** Playback controls shared by animation and particle studios. */
export function TransportControls(props: TransportControlsProps) {
  const subject = () => props.subject ?? 'animation'
  return (
    <div
      role="group"
      aria-label="Playback controls"
      class={`flex items-center gap-0.5 ${props.class ?? ''}`}
    >
      <Show when={props.onPrevious}>
        <ToolbarButton
          label={`Previous ${props.marker ?? 'keyframe'}`}
          icon="skip-back"
          size="xs"
          shortcuts={['[']}
          disabled={props.disabled}
          onClick={() => props.onPrevious?.()}
        />
      </Show>
      <ToolbarButton
        label={props.playing ? `Pause ${subject()}` : `Play ${subject()}`}
        icon={props.playing ? 'pause' : 'play'}
        size="xs"
        shortcuts={['Space']}
        tone={props.playing ? 'primary' : 'default'}
        disabled={props.disabled}
        onClick={() => props.onTogglePlay()}
      />
      <Show when={props.onStop}>
        <ToolbarButton
          label={`Stop ${subject()}`}
          icon="square"
          size="xs"
          disabled={props.disabled}
          onClick={() => props.onStop?.()}
        />
      </Show>
      <Show when={props.onNext}>
        <ToolbarButton
          label={`Next ${props.marker ?? 'keyframe'}`}
          icon="skip-forward"
          size="xs"
          shortcuts={[']']}
          disabled={props.disabled}
          onClick={() => props.onNext?.()}
        />
      </Show>
      <Show when={props.onLoopChange}>
        <ToolbarToggleButton
          label="Loop playback"
          icon="repeat"
          size="xs"
          pressed={props.loop ?? false}
          disabled={props.disabled}
          onPressedChange={value => props.onLoopChange?.(value)}
        />
      </Show>
    </div>
  )
}

export type PlaybackState = 'Playing' | 'Paused' | 'Stopped'

/** Paused once playback has left the start; stopped at the start. */
export function playbackState(playing: boolean, paused: boolean): PlaybackState {
  return playing ? 'Playing' : paused ? 'Paused' : 'Stopped'
}

/** Play state beside a timeline's title, the same in every studio. */
export function PlaybackStateBadge(props: { state: PlaybackState; class?: string }) {
  return (
    <Badge
      size="xs"
      shape="pill"
      variant="outline"
      tone={
        props.state === 'Playing' ? 'primary' : props.state === 'Paused' ? 'warning' : 'default'
      }
      label={props.state}
      class={props.class}
    />
  )
}

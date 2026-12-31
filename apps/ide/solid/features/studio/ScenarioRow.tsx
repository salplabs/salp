import { TooltipArea, Input, NumberScrubField, Switch, ToolbarButton } from '@salplabs/ui'
import { createEffect, createSignal, Show, untrack } from 'solid-js'
import {
  parseTrackText,
  trackText,
  type DriveTrack,
  type QueryKind
} from '../../../app/shared/scenario/scenario'

/** A yes/no value as a switch, any other as a number. */
export function ScenarioValueField(props: {
  label: string
  kind: QueryKind
  value: number
  disabled?: boolean
  onChange: (value: number) => void
}) {
  return (
    <Show
      when={props.kind === 'boolean'}
      fallback={
        <NumberScrubField
          ariaLabel={props.label}
          value={props.value}
          step={0.1}
          digits={2}
          disabled={props.disabled}
          onValueChange={value => props.onChange(value)}
        />
      }
    >
      <Switch
        ariaLabel={props.label}
        size="sm"
        checked={props.value !== 0}
        disabled={props.disabled}
        onCheckedChange={checked => props.onChange(checked ? 1 : 0)}
      />
    </Show>
  )
}

/** One value the game would supply, set by hand or driven over time. */
export function ScenarioRow(props: {
  /** As the asset reads it: `query.ground_speed`, `variable.color_r`. */
  label: string
  kind: QueryKind
  value: number
  onChange(value: number): void
  track?: DriveTrack | null
  /** Offers "Drive over time" when provided. */
  onTrackChange?(track: DriveTrack | null): void
  disabled?: boolean
}) {
  // What the artist is typing, until it parses; the track is what runs.
  const [draft, setDraft] = createSignal<string | null>(null)
  const track = () => props.track ?? null
  const driving = () => track() !== null
  const text = () => draft() ?? (props.track ? trackText(props.track) : '')
  // A track set elsewhere (Reset, a saved scenario) replaces an unfinished draft.
  createEffect(track, track => {
    const typed = untrack(draft)
    const parsed = typed === null ? null : parseTrackText(typed)
    if (typed !== null && (!track || !parsed || trackText(parsed) !== trackText(track)))
      setDraft(null)
  })
  return (
    <li class="flex min-w-0 flex-col gap-0.5 px-1">
      <div class="grid min-w-0 grid-cols-[minmax(0,1fr)_6.5rem_auto] items-center gap-1">
        <TooltipArea
          class="truncate font-mono text-2xs text-[var(--salp-text)]"
          content={props.label}
        >
          {props.label}
        </TooltipArea>
        <ScenarioValueField
          label={props.label}
          kind={props.kind}
          value={props.value}
          disabled={props.disabled || driving()}
          onChange={props.onChange}
        />
        <Show when={props.onTrackChange}>
          <ToolbarButton
            label={
              driving() ? `Stop driving ${props.label} over time` : `Drive ${props.label} over time`
            }
            tooltip={driving() ? 'Stop driving' : 'Drive over time'}
            icon="chart-spline"
            size="xs"
            onClick={() => {
              setDraft(null)
              if (driving()) return props.onTrackChange?.(null)
              const start = props.kind === 'boolean' ? '0:0, 1:1, 2:0' : '0:0, 2:1'
              props.onTrackChange?.(parseTrackText(start))
            }}
          />
        </Show>
      </div>
      <Show when={driving()}>
        <Input
          ariaLabel={`${props.label} over time`}
          description="Seconds and values, looping: 0:0, 1:1, 2:0"
          size="xs"
          value={text()}
          invalid={!parseTrackText(text())}
          onValueChange={value => {
            setDraft(value)
            const track = parseTrackText(value)
            if (track) props.onTrackChange?.(track)
          }}
        />
      </Show>
    </li>
  )
}

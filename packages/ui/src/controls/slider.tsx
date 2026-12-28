import { children, createUniqueId, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Slider as UiSlider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack
} from '@ui-sdk/solid/slider'
import * as rangeStyles from './slider.styles'
import { controlStyles as c } from '../controls.styles'
import { resolveControlSlots, type ControlChrome } from './shared'
import { classes } from '../classes'

export type SliderProps = ControlChrome & {
  /** Decorative track content, like a gradient; the thumb keeps focus and input ownership. */
  track?: JSX.Element
  value: number
  min?: number
  max?: number
  step?: number
  orientation?: 'horizontal' | 'vertical'
  /** Length along the input axis; vertical controls default to 128 pixels. */
  length?: number | string
  onValueChange: (value: number) => void
  onValueCommit?: (value: number) => void
  formatValue?: (value: number) => string
  /** Shows the formatted value beside the label. */
  showValue?: boolean
}

/** A single-thumb ui-sdk slider; the thumb holds a native range input for screen readers. */
export function Slider(source: SliderProps) {
  const props = resolveControlSlots(source)
  const track = children(() => source.track)
  const id = createUniqueId()
  const length = () =>
    typeof props.length === 'number' ? `${Math.max(0, props.length)}px` : props.length
  const describedBy = () =>
    [props.description ? `${id}-description` : '', props.error ? `${id}-error` : '']
      .filter(Boolean)
      .join(' ') || undefined
  return (
    <UiSlider
      class={`${c.slider} ${props.class ?? ''}`}
      style={
        props.orientation === 'vertical'
          ? { height: length() ?? '128px' }
          : length()
            ? { width: length() }
            : undefined
      }
      data-size={props.size ?? 'md'}
      data-invalid={props.invalid || props.error ? '' : undefined}
      value={props.value}
      min={props.min ?? 0}
      max={props.max ?? 100}
      step={props.step ?? 1}
      orientation={props.orientation ?? 'horizontal'}
      disabled={props.disabled}
      readOnly={props.readOnly}
      required={props.required}
      name={props.name}
      format={props.formatValue ?? (value => String(Number(value.toFixed(3))))}
      onValueChange={value => props.onValueChange(value as number)}
      onValueCommit={value => props.onValueCommit?.(value as number)}
    >
      <Show when={props.label || props.showValue}>
        <div class="flex min-w-0 items-baseline justify-between gap-2">
          <Show when={props.label}>
            <span class={c.label} id={`${id}-label`}>
              {props.label}
            </span>
          </Show>
          <Show when={props.showValue}>
            <span
              aria-hidden="true"
              class="shrink-0 font-mono text-2xs tabular-nums text-[var(--salp-text-muted)]"
            >
              {props.formatValue?.(props.value) ?? String(Number(props.value.toFixed(3)))}
            </span>
          </Show>
        </div>
      </Show>
      <SliderControl class={rangeStyles.frame}>
        <SliderTrack
          data-slot="slider-track"
          class={classes(
            rangeStyles.rail,
            track() != null ? rangeStyles.customRail : rangeStyles.defaultRail
          )}
        >
          <span
            aria-hidden="true"
            class={classes(
              rangeStyles.track,
              track() != null ? rangeStyles.customTrack : rangeStyles.defaultTrack
            )}
          >
            <Show when={track() != null} fallback={<SliderIndicator class={rangeStyles.fill} />}>
              {track()}
            </Show>
          </span>
          <SliderThumb
            class={classes(
              rangeStyles.thumb,
              track() != null ? rangeStyles.customThumb : rangeStyles.defaultThumb
            )}
            aria-label={props.label ? undefined : props.ariaLabel}
            aria-labelledby={props.label ? `${id}-label` : undefined}
            aria-describedby={describedBy()}
            aria-invalid={props.invalid || props.error ? 'true' : undefined}
          />
        </SliderTrack>
      </SliderControl>
      <Show when={props.description}>
        <p id={`${id}-description`} class={c.description}>
          {props.description}
        </p>
      </Show>
      <Show when={props.error}>
        <p id={`${id}-error`} class={c.error}>
          {props.error}
        </p>
      </Show>
    </UiSlider>
  )
}

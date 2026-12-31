import { children, createUniqueId, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as rangeStyles from './slider.styles'
import { controlStyles as c } from '../controls.styles'
import { ControlMessages, describedBy, resolveControlSlots, type ControlChrome } from './shared'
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

/** Our look over a native range input, which brings the dragging, the keys and the semantics. */
export function Slider(source: SliderProps) {
  const props = resolveControlSlots(source)
  const track = children(() => source.track)
  const generatedId = createUniqueId()
  const id = () => props.id ?? `salp-slider-${generatedId}`
  const length = () =>
    typeof props.length === 'number' ? `${Math.max(0, props.length)}px` : props.length
  const vertical = () => props.orientation === 'vertical'
  const min = () => props.min ?? 0
  const max = () => props.max ?? 100
  const share = () => {
    const range = max() - min()
    return `${range > 0 ? Math.min(100, Math.max(0, ((props.value - min()) / range) * 100)) : 0}%`
  }
  const text = () => props.formatValue?.(props.value) ?? String(Number(props.value.toFixed(3)))
  const locked = () => props.disabled || props.readOnly
  return (
    <div
      class={classes(c.slider, props.class)}
      style={
        vertical() ? { height: length() ?? '128px' } : length() ? { width: length() } : undefined
      }
      data-slot="slider"
      data-orientation={props.orientation ?? 'horizontal'}
      data-size={props.size ?? 'md'}
      data-disabled={props.disabled ? '' : undefined}
      data-invalid={props.invalid || props.error ? '' : undefined}
    >
      <Show when={props.label || props.showValue}>
        <div class="flex min-w-0 items-baseline justify-between gap-2">
          <Show when={props.label}>
            <label class={c.label} for={id()}>
              {props.label}
            </label>
          </Show>
          <Show when={props.showValue}>
            <span
              aria-hidden="true"
              class="shrink-0 font-mono text-2xs tabular-nums text-[var(--salp-text-muted)]"
            >
              {text()}
            </span>
          </Show>
        </div>
      </Show>
      <div class={rangeStyles.frame}>
        <input
          type="range"
          id={id()}
          class={rangeStyles.input}
          name={props.name}
          min={min()}
          max={max()}
          step={props.step ?? 1}
          value={props.value}
          disabled={props.disabled}
          aria-label={props.label ? undefined : props.ariaLabel}
          aria-orientation={props.orientation ?? 'horizontal'}
          aria-valuetext={props.formatValue ? text() : undefined}
          aria-readonly={props.readOnly ? 'true' : undefined}
          aria-describedby={describedBy(id(), props)}
          aria-invalid={props.invalid || props.error ? 'true' : undefined}
          onPointerDown={event => {
            if (props.readOnly) event.preventDefault()
          }}
          onKeyDown={event => {
            if (props.readOnly && event.key !== 'Tab') event.preventDefault()
          }}
          onInput={event => {
            const input = event.currentTarget
            if (untrack(locked)) return void (input.value = String(untrack(() => props.value)))
            untrack(() => props.onValueChange(input.valueAsNumber))
            // After Solid has applied what the owner made of it.
            queueMicrotask(() => {
              const value = untrack(() => props.value)
              if (input.valueAsNumber !== value) input.value = String(value)
            })
          }}
          onChange={event => {
            if (!locked()) props.onValueCommit?.(event.currentTarget.valueAsNumber)
          }}
        />
        <div
          data-slot="slider-track"
          aria-hidden="true"
          class={classes(
            rangeStyles.rail,
            track() != null ? rangeStyles.customRail : rangeStyles.defaultRail
          )}
        >
          <span
            class={classes(
              rangeStyles.track,
              track() != null ? rangeStyles.customTrack : rangeStyles.defaultTrack
            )}
          >
            <Show
              when={track() != null}
              fallback={
                <span
                  data-slot="slider-indicator"
                  class={rangeStyles.fill}
                  style={vertical() ? { height: share() } : { width: share() }}
                />
              }
            >
              {track()}
            </Show>
          </span>
          <span
            data-slot="slider-thumb"
            class={classes(
              rangeStyles.thumb,
              track() != null ? rangeStyles.customThumb : rangeStyles.defaultThumb
            )}
            style={vertical() ? { bottom: share() } : { 'inset-inline-start': share() }}
          />
        </div>
      </div>
      <ControlMessages id={id()} control={props} />
    </div>
  )
}

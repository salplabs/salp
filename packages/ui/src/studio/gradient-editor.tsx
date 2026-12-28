import { createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { bindDrag } from '@ui-sdk/core'
import { ColorField } from '../controls/color-field'
import { NumberScrubField } from '../controls/number-scrub-field'
import { ToolbarButton } from '../toolbar'
import { classes } from '../classes'

/** `color` is CSS hex: `#rrggbb` or `#rrggbbaa`. `position` runs from 0 to 1. */
export type GradientStop = { id: string; position: number; color: string }
export type GradientEditorProps = {
  stops: readonly GradientStop[]
  onChange(stops: GradientStop[]): void
  onGestureStart?(): void
  onGestureEnd?(): void
  /** Display the position as this range, for example a lifetime in seconds. Defaults to percent. */
  range?: number
  rangeUnit?: string
  readOnly?: boolean
  minStops?: number
  ariaLabel?: string
  class?: string
}

const clamp01 = (value: number) => Math.max(0, Math.min(1, value))
function channels(color: string): [number, number, number, number] {
  const hex = color.replace('#', '')
  const full =
    hex.length === 3 || hex.length === 4 ? [...hex].map(entry => entry + entry).join('') : hex
  const read = (at: number, fallback: number) => {
    const value = Number.parseInt(full.slice(at, at + 2), 16)
    return Number.isFinite(value) ? value : fallback
  }
  return [read(0, 255), read(2, 255), read(4, 255), full.length >= 8 ? read(6, 255) : 255]
}
const hex = (value: number) =>
  Math.round(Math.max(0, Math.min(255, value)))
    .toString(16)
    .padStart(2, '0')
/** Color of a gradient at `position`, interpolated in sRGB like the Bedrock renderer. */
export function sampleGradient(stops: readonly GradientStop[], position: number): string {
  const sorted = [...stops].sort((left, right) => left.position - right.position)
  if (!sorted.length) return '#ffffffff'
  if (position <= sorted[0]!.position) return sorted[0]!.color
  for (let index = 1; index < sorted.length; index++) {
    const right = sorted[index]!,
      left = sorted[index - 1]!
    if (position > right.position) continue
    const factor =
      right.position === left.position
        ? 0
        : (position - left.position) / (right.position - left.position)
    const a = channels(left.color),
      b = channels(right.color)
    return `#${a.map((value, channel) => hex(value + (b[channel]! - value) * factor)).join('')}`
  }
  return sorted.at(-1)!.color
}
const css = (color: string) => {
  const [r, g, b, a] = channels(color)
  return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`
}
const CHECKER = 'repeating-conic-gradient(#8884 0% 25%, transparent 0% 50%) 0 0 / 10px 10px'

/** A gradient bar with draggable stops: click the bar to add, drag to move, Delete to remove. */
export function GradientEditor(props: GradientEditorProps) {
  const sorted = createMemo(() =>
    [...props.stops].sort((left, right) => left.position - right.position)
  )
  const [selected, setSelected] = createSignal<string | null>(
    untrack(() => sorted()[0]?.id ?? null)
  )
  const active = createMemo(
    () => props.stops.find(stop => stop.id === selected()) ?? sorted()[0] ?? null
  )
  const minimum = () => props.minStops ?? 2
  // CSS premultiplies translucent gradient stops. A separate alpha mask keeps
  // the RGB interpolation identical to the colors sampled for new stops.
  const ramp = createMemo(() => {
    const colors: string[] = []
    const opacity: string[] = []
    for (const stop of sorted()) {
      const [r, g, b, a] = channels(stop.color)
      const position = `${stop.position * 100}%`
      colors.push(`rgb(${r}, ${g}, ${b}) ${position}`)
      opacity.push(`rgba(0, 0, 0, ${a / 255}) ${position}`)
    }
    return {
      'background-image': `linear-gradient(90deg, ${colors.join(', ') || 'transparent'})`,
      'mask-image': `linear-gradient(90deg, ${opacity.join(', ') || 'transparent'})`
    }
  })
  let bar: HTMLDivElement | undefined
  const update = (id: string, patch: Partial<GradientStop>) =>
    props.onChange(props.stops.map(stop => (stop.id === id ? { ...stop, ...patch } : { ...stop })))
  const positionAt = (clientX: number) => {
    const rect = bar!.getBoundingClientRect()
    return clamp01((clientX - rect.left) / Math.max(1, rect.width))
  }
  const add = (position: number) => {
    const id = `stop-${Date.now().toString(36)}`
    props.onChange([
      ...props.stops.map(stop => ({ ...stop })),
      { id, position, color: sampleGradient(props.stops, position) }
    ])
    setSelected(id)
  }
  const remove = (id: string) => {
    if (props.stops.length <= minimum()) return
    const next = props.stops.filter(stop => stop.id !== id).map(stop => ({ ...stop }))
    props.onChange(next)
    setSelected(next[0]?.id ?? null)
  }
  let stopDrag: (() => void) | undefined
  onSettled(() => () => stopDrag?.())
  const drag = (stop: GradientStop, event: PointerEvent) => {
    if (props.readOnly || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    setSelected(stop.id)
    const handle = event.currentTarget as HTMLElement
    handle.focus()
    const from = stop.position
    let moved = false
    stopDrag?.()
    // ui-sdk follows the pointer, a move per frame; Escape puts the stop back.
    stopDrag = bindDrag(handle, event, {
      cancelOnEscape: true,
      onMove: ({ x }) => {
        if (!moved) {
          moved = true
          props.onGestureStart?.()
        }
        update(stop.id, { position: positionAt(x) })
      },
      onEnd: (end, canceled) => {
        stopDrag = undefined
        if (!moved) return
        if (canceled && end.type !== 'pointercancel') update(stop.id, { position: from })
        props.onGestureEnd?.()
      }
    })
  }
  const keys = (stop: GradientStop, event: KeyboardEvent) => {
    if (props.readOnly) return
    const step = event.shiftKey ? 0.1 : 0.01
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      update(stop.id, {
        position: clamp01(stop.position + (event.key === 'ArrowLeft' ? -step : step))
      })
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      remove(stop.id)
    }
  }
  const range = () => props.range ?? 100
  const unit = () => (props.range === undefined ? '%' : (props.rangeUnit ?? ''))
  return (
    <div
      role="group"
      aria-label={props.ariaLabel ?? 'Gradient'}
      class={`space-y-2 ${props.class ?? ''}`}
    >
      <div class="relative px-1.5 pb-3">
        <div
          ref={element => {
            bar = element
          }}
          role="presentation"
          class={classes(
            'h-6 touch-none select-none rounded-md border border-[var(--salp-border)] shadow-inner',
            !props.readOnly && 'cursor-copy'
          )}
          style={{ background: CHECKER }}
          onPointerDown={event => {
            if (!props.readOnly && event.button === 0 && event.target === bar)
              add(positionAt(event.clientX))
          }}
        >
          <div class="pointer-events-none size-full rounded-[inherit]" style={ramp()} />
        </div>
        <For each={sorted()} keyed={stop => stop.id}>
          {stop => (
            <button
              type="button"
              role="slider"
              aria-label={`Gradient stop at ${Math.round(stop().position * 100)}%`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(stop().position * 100)}
              class={classes(
                'absolute top-4 size-3.5 -translate-x-1/2 touch-none select-none rounded-full border-2 shadow outline-none transition-[box-shadow] focus-visible:ring-2 focus-visible:ring-[var(--salp-accent)]/50',
                active()?.id === stop().id
                  ? 'z-10 border-[var(--salp-accent)] scale-110'
                  : 'border-[var(--salp-surface)]',
                !props.readOnly && 'cursor-ew-resize'
              )}
              style={{
                left: `calc(0.375rem + ${stop().position} * (100% - 0.75rem))`,
                background: `linear-gradient(${css(stop().color)}, ${css(stop().color)}), ${CHECKER}`
              }}
              onPointerDown={event => drag(stop(), event)}
              onFocus={() => setSelected(stop().id)}
              onKeyDown={event => keys(stop(), event)}
            />
          )}
        </For>
      </div>
      <Show when={active()}>
        {stop => (
          <div class="flex min-w-0 items-center gap-1">
            <NumberScrubField
              ariaLabel="Stop position"
              value={Number((stop().position * range()).toFixed(3))}
              min={0}
              max={range()}
              step={range() / 100}
              unit={unit()}
              class="w-20 shrink-0"
              disabled={props.readOnly}
              onScrubStart={() => props.onGestureStart?.()}
              onScrubEnd={() => props.onGestureEnd?.()}
              onValueChange={value => update(stop().id, { position: clamp01(value / range()) })}
            />
            <ColorField
              alpha
              ariaLabel="Stop color"
              size="xs"
              class="min-w-0 flex-1"
              value={stop().color}
              disabled={props.readOnly}
              onValueChange={color => update(stop().id, { color })}
            />
            <ToolbarButton
              label="Remove stop"
              icon="trash"
              size="xs"
              disabled={props.readOnly || props.stops.length <= minimum()}
              onClick={() => remove(stop().id)}
            />
          </div>
        )}
      </Show>
    </div>
  )
}

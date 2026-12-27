import { For, Show } from 'solid-js'
import { NumberScrubField } from '../controls/number-scrub-field'
export type VectorFieldProps = {
  label: string
  value: readonly number[]
  onValueChange: (value: number[], axis: number) => void
  axes?: readonly string[]
  min?: number
  max?: number
  step?: number
  disabled?: boolean
  readOnly?: boolean
  /** `row` is the dense label-left studio inspector layout with axis-colored scrub handles. */
  layout?: 'stacked' | 'row'
  /** Unit shown after each component. */
  unit?: string
  onGestureStart?: () => void
  onGestureEnd?: (cancelled: boolean) => void
  class?: string
}
const AXIS_COLORS: Record<string, string> = {
  X: 'var(--salp-danger)',
  Y: 'var(--salp-success)',
  Z: 'var(--salp-info)',
  U: 'var(--salp-danger)',
  V: 'var(--salp-success)'
}
/** One NumberScrubField per component, stacked under the label or in the dense row layout with axis colors. */
export function VectorField(props: VectorFieldProps) {
  const axes = () =>
    props.axes ?? props.value.map((_, index) => ['X', 'Y', 'Z', 'W'][index] ?? String(index + 1))
  const change = (index: number, value: number) => {
    const next = [...props.value]
    next[index] = value
    props.onValueChange(next, index)
  }
  return (
    <Show
      when={props.layout === 'row'}
      fallback={
        <div role="group" aria-label={props.label} class={`space-y-1 ${props.class ?? ''}`}>
          <span class="block text-xs text-[var(--salp-text-muted)]">{props.label}</span>
          <div class="grid grid-flow-col auto-cols-fr gap-1.5">
            <For each={axes()}>
              {(axis, index) => (
                <NumberScrubField
                  ariaLabel={`${props.label} ${axis}`}
                  axis={axis}
                  color={AXIS_COLORS[axis]}
                  value={props.value[index()] ?? 0}
                  size="sm"
                  unit={props.unit}
                  min={props.min}
                  max={props.max}
                  step={props.step}
                  disabled={props.disabled}
                  readOnly={props.readOnly}
                  onScrubStart={props.onGestureStart}
                  onScrubEnd={(_value, cancelled) => props.onGestureEnd?.(cancelled)}
                  onValueChange={value => change(index(), value)}
                />
              )}
            </For>
          </div>
        </div>
      }
    >
      <div
        role="group"
        aria-label={props.label}
        data-slot="vector-row"
        class={`grid min-w-0 grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-x-1.5 ${props.class ?? ''}`}
      >
        <span class="truncate text-2xs text-[var(--salp-text-muted)]">{props.label}</span>
        <div class="grid grid-flow-col auto-cols-fr gap-1">
          <For each={axes()}>
            {(axis, index) => (
              <NumberScrubField
                ariaLabel={`${props.label} ${axis}`}
                axis={axis}
                color={AXIS_COLORS[axis]}
                value={props.value[index()] ?? 0}
                unit={props.unit}
                min={props.min}
                max={props.max}
                step={props.step}
                disabled={props.disabled}
                readOnly={props.readOnly}
                onScrubStart={props.onGestureStart}
                onScrubEnd={(_value, cancelled) => props.onGestureEnd?.(cancelled)}
                onValueChange={value => change(index(), value)}
              />
            )}
          </For>
        </div>
      </div>
    </Show>
  )
}

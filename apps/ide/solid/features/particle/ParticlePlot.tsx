import { Show } from 'solid-js'

const number = (value: number) => String(Number(value.toFixed(3)))

/** A value from birth to death as a small line, with its range in words. */
export function ParticlePlot(props: { label: string; points: readonly number[] | null }) {
  const range = () => {
    const points = props.points!
    return { low: Math.min(...points), high: Math.max(...points) }
  }
  const path = () => {
    const points = props.points!
    const { low, high } = range()
    return points
      .map((value, index) => {
        const y = high > low ? 1 - (value - low) / (high - low) : 0.5
        return `${((index / (points.length - 1)) * 100).toFixed(2)},${(y * 16 + 2).toFixed(2)}`
      })
      .join(' ')
  }
  return (
    <Show when={props.points && props.points.length > 1}>
      <div class="flex min-w-0 items-center gap-1.5">
        <svg
          role="img"
          aria-label={`${props.label} over life: ${number(props.points![0]!)} to ${number(props.points!.at(-1)!)}`}
          class="h-5 min-w-0 flex-1 rounded-sm bg-[var(--salp-surface-muted)]/60"
          viewBox="0 0 100 20"
          preserveAspectRatio="none"
        >
          <polyline
            points={path()}
            fill="none"
            stroke="var(--salp-accent)"
            stroke-width="1.5"
            vector-effect="non-scaling-stroke"
          />
        </svg>
        <span class="shrink-0 font-mono text-3xs tabular-nums text-[var(--salp-text-dimmed)]">
          {range().low === range().high
            ? number(range().low)
            : `${number(range().low)}…${number(range().high)}`}
        </span>
      </div>
    </Show>
  )
}

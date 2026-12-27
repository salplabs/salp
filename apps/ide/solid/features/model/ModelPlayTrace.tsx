import { TooltipArea } from '@salpland/ui'
import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import type { TraceFrame } from '@salpland/model-viewer/core'
import { frameAt, stateHue, traceLayout } from '../../../app/features/model/entityTrace'

const WIDTH = 240
const STATE_LANE = 14
const VARIABLE_LANE = 18
const GAP = 3

/** The last seconds of play: controller states as coloured bars, variables as lines. */
export function ModelPlayTrace(props: {
  frames: readonly TraceFrame[]
  /** Hold the entity at a moment while the trace is pressed; null when released. */
  onRewind?: (time: number | null) => void
}) {
  const layout = createMemo(() => traceLayout(props.frames))
  const [hover, setHover] = createSignal<number | null>(null)
  const x = (time: number) => {
    const current = layout()
    if (!current) return 0
    return ((time - current.start) / Math.max(1e-6, current.end - current.start)) * WIDTH
  }
  const height = () => {
    const current = layout()
    if (!current) return 0
    return (
      current.controllers.length * (STATE_LANE + GAP) +
      current.variables.length * (VARIABLE_LANE + GAP)
    )
  }
  const hovered = createMemo(() => {
    const time = hover()
    return time === null ? (props.frames.at(-1) ?? null) : frameAt(props.frames, time)
  })
  const onPointer = (event: PointerEvent) => {
    const current = layout()
    const svg = event.currentTarget as SVGSVGElement
    const rect = svg.getBoundingClientRect()
    if (!current || rect.width <= 0) return
    const fraction = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
    const time = current.start + fraction * (current.end - current.start)
    setHover(time)
    if (scrubbing) props.onRewind?.(time)
  }
  // Pressing the trace shows the model as it was there; releasing plays on.
  let scrubbing = false
  const press = (event: PointerEvent) => {
    if (event.button !== 0 || !props.onRewind) return
    scrubbing = true
    ;(event.currentTarget as Element).setPointerCapture?.(event.pointerId)
    onPointer(event)
  }
  const release = () => {
    if (!scrubbing) return
    scrubbing = false
    props.onRewind?.(null)
  }
  onCleanup(release)
  return (
    <Show
      when={layout()}
      fallback={
        <p class="px-2 py-2 text-2xs text-[var(--salp-text-muted)]">
          Play the entity to record what its controllers do.
        </p>
      }
    >
      {current => (
        <div class="flex min-w-0 flex-col gap-1 p-1">
          <svg
            aria-hidden="true"
            class="w-full touch-none"
            viewBox={`0 0 ${WIDTH} ${height()}`}
            preserveAspectRatio="none"
            style={{ height: `${height()}px` }}
            onPointerMove={onPointer}
            onPointerDown={press}
            onPointerUp={release}
            onPointerCancel={release}
            onPointerLeave={() => {
              if (!scrubbing) setHover(null)
            }}
          >
            <For each={current().controllers}>
              {(lane, index) => (
                <g transform={`translate(0 ${index() * (STATE_LANE + GAP)})`}>
                  <For each={lane.segments}>
                    {segment => (
                      <rect
                        x={x(segment.start)}
                        width={Math.max(1, x(segment.end) - x(segment.start))}
                        height={STATE_LANE}
                        rx={2}
                        fill={`hsl(${stateHue(segment.state)} 55% 50%)`}
                      >
                        <title>{segment.state}</title>
                      </rect>
                    )}
                  </For>
                </g>
              )}
            </For>
            <For each={current().variables}>
              {(lane, index) => {
                const top = () =>
                  current().controllers.length * (STATE_LANE + GAP) +
                  index() * (VARIABLE_LANE + GAP)
                const y = (value: number) =>
                  top() +
                  VARIABLE_LANE -
                  ((value - lane.min) / (lane.max - lane.min)) * VARIABLE_LANE
                return (
                  <polyline
                    fill="none"
                    stroke="var(--salp-accent)"
                    stroke-width={1}
                    vector-effect="non-scaling-stroke"
                    points={lane.points.map(([time, value]) => `${x(time)},${y(value)}`).join(' ')}
                  />
                )
              }}
            </For>
            <Show when={hover()}>
              {time => (
                <line
                  x1={x(time())}
                  x2={x(time())}
                  y1={0}
                  y2={height()}
                  stroke="var(--salp-text)"
                  stroke-width={1}
                  vector-effect="non-scaling-stroke"
                />
              )}
            </Show>
          </svg>
          <Show when={hovered()}>
            {frame => (
              <dl
                aria-label="Recorded frame"
                class="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 text-3xs"
              >
                <dt class="text-[var(--salp-text-muted)]">Time</dt>
                <dd class="m-0 font-mono">{frame().time.toFixed(2)} s</dd>
                <For each={Object.keys(frame().states)}>
                  {id => (
                    <>
                      <dt class="truncate text-[var(--salp-text-muted)]">
                        <TooltipArea class="block truncate" content={id}>
                          {id.replace(/^controller\.animation\./, '')}
                        </TooltipArea>
                      </dt>
                      <dd class="m-0 font-mono">{frame().states[id]}</dd>
                    </>
                  )}
                </For>
                <For each={current().variables}>
                  {lane => (
                    <>
                      <dt class="truncate text-[var(--salp-text-muted)]">v.{lane.name}</dt>
                      <dd class="m-0 font-mono">
                        {(frame().variables[lane.name] ?? 0).toFixed(2)}
                      </dd>
                    </>
                  )}
                </For>
              </dl>
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}

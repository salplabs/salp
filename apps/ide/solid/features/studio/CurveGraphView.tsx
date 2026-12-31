import { For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { formatModelNumber } from '@salplabs/editor-model'
import type {
  CurveGraph,
  CurveGraphInput
} from '../../../app/features/shared/curveGraph/createCurveGraph'

/** Curves over time with their keys and handles. Both studios edit theirs here. */
export function CurveGraphView(props: {
  graph: CurveGraphInput
  view: CurveGraph
  ariaLabel: string
  /** Shown instead of the graph while there is nothing to draw. */
  empty?: JSX.Element
  /** Seconds unless the graph runs over something else. */
  formatTime?(time: number): string
}) {
  const { graph, view } = untrack(() => props)
  const time = (value: number) => props.formatTime?.(value) ?? `${formatModelNumber(value, 2)}s`
  const spoken = (value: number) => props.formatTime?.(value) ?? `${value} seconds`
  /** A label at the right edge sits before its line. */
  const last = (tick: number) => view.x(tick) > view.size[0]().width - 28
  return (
    <div
      ref={element => {
        view.host[1](element)
      }}
      class="relative min-h-28 flex-1 overflow-hidden rounded border border-[var(--salp-border)]"
    >
      <Show when={!props.empty} fallback={props.empty}>
        <svg
          width={view.size[0]().width}
          height={view.size[0]().height}
          class="absolute inset-0 touch-none select-none"
          role="img"
          aria-label={props.ariaLabel}
          onPointerDown={event => view.onBackgroundPointerDown(event)}
          onDblClick={event => view.onBackgroundDoubleClick(event)}
        >
          <For each={view.valueTicks()}>
            {tick => (
              <g>
                <line
                  x1={view.PAD_X}
                  x2={view.size[0]().width}
                  y1={view.y(tick)}
                  y2={view.y(tick)}
                  stroke="var(--salp-border)"
                />
                <text
                  x={view.PAD_X - 4}
                  y={view.y(tick) + 3}
                  text-anchor="end"
                  font-size="9"
                  fill="var(--salp-text-muted)"
                >
                  {formatModelNumber(tick, 2)}
                </text>
              </g>
            )}
          </For>
          <For each={view.timeTicks()}>
            {tick => (
              <g>
                <line
                  x1={view.x(tick)}
                  x2={view.x(tick)}
                  y1={0}
                  y2={view.size[0]().height}
                  stroke="var(--salp-border)"
                  stroke-dasharray="2 4"
                />
                <text
                  x={view.x(tick) + (last(tick) ? -2 : 2)}
                  text-anchor={last(tick) ? 'end' : 'start'}
                  y={view.size[0]().height - 2}
                  font-size="9"
                  fill="var(--salp-text-muted)"
                >
                  {time(tick)}
                </text>
              </g>
            )}
          </For>
          <For each={view.curves()}>
            {(segments, axis) => (
              <For each={segments}>
                {points => (
                  <polyline
                    points={points}
                    fill="none"
                    stroke={graph.axes[axis()]?.color}
                    stroke-width={1.5}
                    stroke-linejoin="round"
                  />
                )}
              </For>
            )}
          </For>
          <Show when={graph.currentTime !== null}>
            <line
              x1={view.x(Math.min(graph.currentTime ?? 0, view.span()))}
              x2={view.x(Math.min(graph.currentTime ?? 0, view.span()))}
              y1={0}
              y2={view.size[0]().height}
              stroke="var(--salp-accent)"
            />
          </Show>
          <For each={graph.keys}>
            {key => (
              <g>
                <rect
                  data-keyframe=""
                  data-selected={graph.selectedTime === key.time ? '' : undefined}
                  x={view.x(view.displayTime(key)) - 3}
                  y={2}
                  width={6}
                  height={6}
                  fill={
                    graph.selectedTime === key.time
                      ? 'var(--salp-accent)'
                      : 'var(--salp-text-muted)'
                  }
                  tabindex="0"
                  role="button"
                  aria-label={`Keyframe at ${spoken(key.time)}`}
                  onKeyDown={event => view.onGraphKeydown(event, key, null)}
                  onPointerDown={event => view.onKeyPointerDown(event, key, null)}
                  onPointerMove={event => view.onKeyPointerMove(event)}
                  onPointerUp={event => view.onKeyPointerUp(event)}
                  onPointerCancel={() => view.cancelDrag()}
                  onLostPointerCapture={() => view.cancelDrag()}
                />
                <For each={graph.axes}>
                  {(axis, index) => (
                    <Show
                      when={
                        view.visible[0]()[index()] &&
                        view.keyValue(key, index() as 0 | 1 | 2) !== null
                      }
                    >
                      <circle
                        cx={view.x(view.displayTime(key))}
                        cy={view.y(view.keyValue(key, index() as 0 | 1 | 2) ?? 0)}
                        r={4}
                        fill={key.editable ? axis.color : 'var(--salp-surface)'}
                        stroke={axis.color}
                        stroke-width={1.5}
                        tabindex="0"
                        role="button"
                        aria-label={`${axis.label} value at ${spoken(key.time)}`}
                        onKeyDown={event => view.onGraphKeydown(event, key, index() as 0 | 1 | 2)}
                        onPointerDown={event =>
                          view.onKeyPointerDown(event, key, index() as 0 | 1 | 2)
                        }
                        onPointerMove={event => view.onKeyPointerMove(event)}
                        onPointerUp={event => view.onKeyPointerUp(event)}
                        onPointerCancel={() => view.cancelDrag()}
                        onLostPointerCapture={() => view.cancelDrag()}
                      />
                    </Show>
                  )}
                </For>
              </g>
            )}
          </For>
          <Show when={view.selectedKey()?.bezier}>
            <For each={graph.axes}>
              {(axis, index) => (
                <For each={['left', 'right'] as const}>
                  {side => (
                    <Show
                      when={
                        view.visible[0]()[index()] &&
                        view.selectedKey() &&
                        view.canShowHandle(view.selectedKey()!, side)
                      }
                    >
                      <g>
                        <line
                          x1={view.x(view.selectedKey()!.time)}
                          y1={view.y(view.selectedKey()!.value[index()] ?? 0)}
                          x2={view.x(
                            view.handleTime(view.selectedKey()!, index() as 0 | 1 | 2, side)
                          )}
                          y2={view.y(
                            view.handleValue(view.selectedKey()!, index() as 0 | 1 | 2, side)
                          )}
                          stroke={axis.color}
                          stroke-dasharray="2 2"
                          // It starts on the key, which has to stay draggable.
                          pointer-events="none"
                        />
                        <circle
                          cx={view.x(
                            view.handleTime(view.selectedKey()!, index() as 0 | 1 | 2, side)
                          )}
                          cy={view.y(
                            view.handleValue(view.selectedKey()!, index() as 0 | 1 | 2, side)
                          )}
                          r={4}
                          fill="var(--salp-surface)"
                          stroke={axis.color}
                          data-bezier-handle={`${axis.label}-${side}`}
                          onPointerDown={event =>
                            view.onHandlePointerDown(
                              event,
                              view.selectedKey()!,
                              index() as 0 | 1 | 2,
                              side
                            )
                          }
                          onPointerMove={event => view.onHandlePointerMove(event)}
                          onPointerUp={event => view.onHandlePointerUp(event)}
                          onPointerCancel={() => view.cancelDrag()}
                          onLostPointerCapture={() => view.cancelDrag()}
                        />
                      </g>
                    </Show>
                  )}
                </For>
              )}
            </For>
          </Show>
        </svg>
      </Show>
      <Show when={view.drag[0]()}>
        {drag => (
          <span
            role="status"
            class="pointer-events-none absolute right-2 top-1 rounded bg-[var(--salp-surface)]/90 px-1 font-mono text-3xs"
          >
            {props.formatTime?.(drag().to) ?? `${drag().to.toFixed(2)}s`}
          </span>
        )}
      </Show>
    </div>
  )
}

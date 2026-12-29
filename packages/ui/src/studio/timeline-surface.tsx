import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { bindDrag } from '@ui-sdk/core'
import { Icon } from '../primitives'
import { ToolbarButton } from '../toolbar'
import {
  adjacentTimelineTime,
  formatTimelineTime,
  sparklinePoints,
  snapTimelineTime,
  timelineRulerTicks,
  timelineTimeFromClientX,
  timelineToneColor,
  type TimelineGroup,
  type TimelineMarker,
  type TimelineMarkerMove,
  type TimelineMarkerSelection,
  type TimelineTrack
} from './timeline-model'
import { classes } from '../classes'

export type TimelineSurfaceHandle = {
  markerElement(id: string): HTMLElement | null
  scrollTimeIntoView(time: number): void
}
export type TimelineSurfaceProps = {
  duration: number
  currentTime: number
  tracks: TimelineTrack[]
  /** Aggregate row pinned above all tracks. */
  overviewMarkers?: TimelineMarker[]
  overviewLabel?: string
  /** Allows double-click insertion beyond the end, as a multiple of `duration`. */
  insertionLimit?: number
  groups: TimelineGroup[]
  zoom: number
  /** Retimed markers and scrubbing snap to this many seconds; hold Alt for free movement. */
  snapStep?: number
  ariaLabel?: string
  /** Names the clock in the ruler's corner, for docks that stack two timelines. */
  title?: string
  /** Accessible name of the playhead; defaults to `Animation playhead`. */
  playheadLabel?: string
  /** The time and zoom bar below the tracks; on by default. */
  footer?: boolean
  onSeek(time: number): void
  onSelectMarker(value: TimelineMarkerSelection): void
  onMoveMarker(value: TimelineMarkerMove): void
  onAddMarker(value: { trackId: string; time: number }): void
  onSelectTrack(id: string): void
  onToggleGroup(id: string): void
  onRemoveMarker?(value: TimelineMarkerSelection): void
  onZoom(value: number): void
  onScrubStart(id?: string): void
  onScrubEnd(): void
  onKeyDown?(event: KeyboardEvent): void
  ref?(handle: TimelineSurfaceHandle): void
  /** Extra actions in the footer next to the zoom controls. */
  footerActions?: JSX.Element
  class?: string
}
type Preview = { id: string; time: number; from: number; group?: string }
type Drag = {
  id: string
  track: string
  from: number
  next: number
  group?: string
}
const LABEL_WIDTH = '9rem'
const MIN_ZOOM = 1,
  MAX_ZOOM = 16

/**
 * Dope-sheet timeline shared by Model and Particle studios: a sticky ruler with a draggable playhead,
 * an aggregate overview lane, collapsible grouped tracks and retimable markers.
 */
export function TimelineSurface(props: TimelineSurfaceProps) {
  let root: HTMLDivElement | undefined, ruler: HTMLDivElement | undefined
  const markers = new Map<string, HTMLElement>()
  const [preview, setPreview] = createSignal<Preview | null>(null)
  let dragging: Drag | null = null
  let scrubbing: number | null = null
  // ui-sdk follows the pointer (capture, a move per frame, Escape cancels); this ends it early.
  let stopGesture: (() => void) | undefined
  const duration = () => Math.max(props.duration, 0.05)
  const ratio = (time: number) => Math.min(1, Math.max(0, time / duration()))
  const at = (event: PointerEvent | MouseEvent) =>
    timelineTimeFromClientX(
      event.clientX,
      ruler?.getBoundingClientRect() ?? { left: 0, width: 0 },
      duration(),
      event.altKey ? undefined : props.snapStep
    )
  const time = (marker: TimelineMarker) => {
    const active = preview()
    return active &&
      (active.id === marker.id ||
        (active.group && active.group === marker.previewGroup && active.from === marker.time))
      ? active.time
      : marker.time
  }
  const ticks = createMemo(() =>
    timelineRulerTicks(duration(), Math.max(6, Math.round(8 * props.zoom)))
  )
  const sections = createMemo(() => {
    const ungrouped = props.tracks.filter(
      track => !track.group || !props.groups.some(group => group.id === track.group)
    )
    return [
      ...(ungrouped.length ? [{ group: null, tracks: ungrouped }] : []),
      ...props.groups
        .map(group => ({ group, tracks: props.tracks.filter(track => track.group === group.id) }))
        .filter(section => section.tracks.length)
    ]
  })
  const visibleTracks = createMemo(() =>
    sections().flatMap(section => (!section.group || section.group.expanded ? section.tracks : []))
  )
  const release = () => {
    stopGesture?.()
    stopGesture = undefined
    dragging = null
    setPreview(null)
  }
  const cancel = () => {
    const active = !!dragging || scrubbing !== null
    release()
    scrubbing = null
    if (active) props.onScrubEnd()
  }
  const startMarker = (event: PointerEvent, trackId: string, marker: TimelineMarker) => {
    if (event.button !== 0 || marker.disabled || dragging || scrubbing !== null) return
    event.preventDefault()
    event.stopPropagation()
    const element = event.currentTarget as HTMLElement
    element.focus({ preventScroll: true })
    props.onSelectMarker({ trackId, markerId: marker.id, element })
    props.onScrubStart(marker.id)
    const drag: Drag = {
      id: marker.id,
      track: trackId,
      from: marker.time,
      next: marker.time,
      group: marker.previewGroup
    }
    dragging = drag
    stopGesture = bindDrag(element, event, {
      threshold: 4,
      cancelOnEscape: true,
      onMove: ({ event: move }) => {
        drag.next = at(move)
        setPreview({ id: drag.id, time: drag.next, from: drag.from, group: drag.group })
      },
      onEnd: (_end, canceled) => {
        stopGesture = undefined
        if (dragging !== drag) return
        if (canceled) return cancel()
        release()
        if (drag.next !== drag.from)
          props.onMoveMarker({
            trackId: drag.track,
            markerId: drag.id,
            from: drag.from,
            to: drag.next
          })
        props.onScrubEnd()
      }
    })
  }
  const startScrub = (event: PointerEvent) => {
    if (event.button !== 0 || dragging || scrubbing !== null || !root) return
    event.preventDefault()
    root.focus({ preventScroll: true })
    scrubbing = event.pointerId
    props.onScrubStart()
    props.onSeek(at(event))
    stopGesture = bindDrag(root, event, {
      cancelOnEscape: true,
      onMove: ({ event: move }) => props.onSeek(at(move)),
      onEnd: () => {
        stopGesture = undefined
        if (scrubbing === null) return
        scrubbing = null
        props.onScrubEnd()
      }
    })
  }
  // A marker that disappears, moves or becomes disabled mid-drag cancels the gesture without writing.
  createEffect(
    () =>
      visibleTracks()
        .map(track => ({
          id: track.id,
          markers: track.markers.map(marker => ({
            id: marker.id,
            time: marker.time,
            disabled: marker.disabled
          }))
        }))
        .concat(
          props.overviewMarkers
            ? [
                {
                  id: 'overview',
                  markers: props.overviewMarkers.map(marker => ({
                    id: marker.id,
                    time: marker.time,
                    disabled: marker.disabled
                  }))
                }
              ]
            : []
        ),
    current => {
      if (!dragging) return
      const marker = current
        .find(track => track.id === dragging!.track)
        ?.markers.find(marker => marker.id === dragging!.id)
      if (!marker || marker.disabled || marker.time !== dragging.from) untrack(cancel)
    }
  )
  const scrollTimeIntoView = (value: number) => {
    if (!root || !ruler) return
    const left = ruler.offsetLeft + ratio(value) * ruler.offsetWidth
    root.scrollLeft = Math.max(0, left - root.clientWidth / 2)
  }
  const zoom = (value: number, anchor = props.currentTime) => {
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(value * 1000) / 1000))
    if (next === props.zoom) return
    props.onZoom(next)
    // Solid flushes the zoomed width first; the scroll correction then reads the new layout.
    queueMicrotask(() => {
      if (!root?.isConnected) return
      if (next === 1) root.scrollLeft = 0
      else scrollTimeIntoView(anchor)
    })
  }
  const add = (event: MouseEvent, trackId: string) => {
    const rect = ruler?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const limit = props.insertionLimit ?? 1
    const span = Math.max(props.duration, limit > 1 ? 0.01 : 0)
    const raw = Math.max(0, Math.min(limit, (event.clientX - rect.left) / rect.width)) * span
    props.onAddMarker({
      trackId,
      time: snapTimelineTime(raw, event.altKey ? undefined : props.snapStep, span * limit)
    })
  }
  const allTimes = () =>
    [...(props.overviewMarkers ?? []), ...props.tracks.flatMap(track => track.markers)].map(
      marker => marker.time
    )
  onSettled(() => {
    props.ref?.({
      markerElement: id => {
        const element = markers.get(id)
        return element && root?.contains(element) ? element : null
      },
      scrollTimeIntoView
    })
    return cancel
  })
  const markerButton = (
    trackId: string,
    trackLabel: () => string,
    marker: () => TimelineMarker,
    overview: boolean
  ) => {
    const color = () =>
      marker().selected ? 'var(--salp-accent)' : timelineToneColor(marker().color)
    const shape = () => (marker().kind === 'event' ? 'event' : (marker().shape ?? 'diamond'))
    const id = untrack(marker).id
    let button: HTMLButtonElement | undefined
    onCleanup(() => {
      if (markers.get(id) === button) markers.delete(id)
    })
    return (
      <button
        ref={element => {
          button = element
          markers.set(id, element)
        }}
        type="button"
        data-marker-id={marker().id}
        data-shape={shape()}
        aria-label={marker().label ?? `${trackLabel()} key at ${marker().time} seconds`}
        aria-pressed={marker().selected ? 'true' : 'false'}
        disabled={marker().disabled}
        class={classes(
          'absolute top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize touch-none select-none outline-none transition-shadow duration-75 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:shadow-[0_0_0_2px_var(--salp-surface),0_0_0_3px_var(--salp-text)]',
          overview ? 'size-2.5' : 'size-3',
          marker().selected &&
            'z-20 shadow-[0_0_0_2px_var(--salp-surface),0_0_0_3px_var(--salp-accent)]',
          shape() === 'diamond' && 'rotate-45 rounded-xs',
          shape() === 'square' && 'rounded-xs',
          shape() === 'circle' && 'rounded-full',
          shape() === 'triangle' && '[clip-path:polygon(50%_0%,100%_100%,0%_100%)]',
          shape() === 'event' && 'rounded-[999px_999px_999px_2px] border-2 border-dashed'
        )}
        style={{
          left: `${ratio(time(marker())) * 100}%`,
          background: shape() === 'event' ? 'transparent' : color(),
          'border-color': shape() === 'event' ? color() : undefined
        }}
        onPointerDown={event => startMarker(event, trackId, marker())}
        onDblClick={event => event.stopPropagation()}
        onContextMenu={event => {
          event.preventDefault()
          if (!marker().disabled)
            props.onRemoveMarker?.({ trackId, markerId: marker().id, element: event.currentTarget })
        }}
        onClick={event => {
          event.stopPropagation()
          if (event.detail === 0)
            props.onSelectMarker({ trackId, markerId: marker().id, element: event.currentTarget })
        }}
      />
    )
  }
  const lane = (
    trackId: string,
    label: () => string,
    list: () => TimelineMarker[],
    overview: boolean,
    track?: () => TimelineTrack
  ) => (
    <div
      class={classes(
        'relative h-6 touch-none select-none',
        overview && 'bg-[var(--salp-surface-elevated)]/60'
      )}
      data-track-id={trackId}
      onPointerDown={startScrub}
      onDblClick={event => add(event, trackId)}
    >
      <For each={track?.().spans ?? []} keyed={span => span.id}>
        {span => (
          <div
            data-slot="timeline-span"
            class="pointer-events-none absolute inset-y-1 overflow-hidden rounded-xs px-1 text-4xs leading-4 text-[var(--salp-text-highlighted)]"
            style={{
              left: `${ratio(span().start) * 100}%`,
              width: `${Math.max(0, ratio(span().end) - ratio(span().start)) * 100}%`,
              background:
                span().fill ??
                `color-mix(in srgb, ${timelineToneColor(span().color)} ${span().faint ? 12 : 28}%, transparent)`,
              'border-inline-start': `2px solid ${timelineToneColor(span().color)}`
            }}
          >
            <span class="truncate">{span().label}</span>
          </div>
        )}
      </For>
      <Show when={track?.().sparkline?.length}>
        <svg
          data-slot="timeline-sparkline"
          aria-hidden="true"
          class="pointer-events-none absolute top-1 h-4 overflow-visible"
          style={{
            left: `${ratio(track!().sparklineRange?.start ?? 0) * 100}%`,
            width: `${Math.max(0, ratio(track!().sparklineRange?.end ?? props.duration) - ratio(track!().sparklineRange?.start ?? 0)) * 100}%`
          }}
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
        >
          <polyline
            fill="none"
            stroke={timelineToneColor(track!().color ?? 'primary')}
            stroke-width="1.5"
            vector-effect="non-scaling-stroke"
            points={sparklinePoints(track!().sparkline ?? [])}
          />
        </svg>
      </Show>
      <Show when={overview}>
        <div
          class="pointer-events-none absolute inset-y-0 left-0 bg-[var(--salp-accent)]/12"
          style={{ width: `${ratio(props.currentTime) * 100}%` }}
        />
      </Show>
      <For each={list()} keyed={marker => marker.id}>
        {marker => markerButton(trackId, label, marker, overview)}
      </For>
    </div>
  )
  const columns = { 'grid-template-columns': `${LABEL_WIDTH} minmax(0,1fr)` }
  const playheadLeft = (value: number) =>
    `calc(${LABEL_WIDTH} + (100% - ${LABEL_WIDTH}) * ${ratio(value)})`
  return (
    <div
      data-slot="timeline-surface"
      class={`flex min-h-0 min-w-0 flex-1 flex-col ${props.class ?? ''}`}
    >
      <div
        ref={element => {
          root = element
          // Non-passive so Ctrl/Cmd + wheel zooms instead of zooming the page.
          element.addEventListener(
            'wheel',
            event => {
              if (!(event.ctrlKey || event.metaKey)) return
              event.preventDefault()
              // A pinch is many small steps, and a notch of a wheel is a single large one.
              const step = Math.exp(event.deltaY * (event.deltaMode ? -0.16 : -0.01))
              zoom(
                props.zoom * Math.min(Math.max(step, 1 / 1.15), 1.15),
                timelineTimeFromClientX(
                  event.clientX,
                  ruler?.getBoundingClientRect() ?? { left: 0, width: 0 },
                  duration()
                )
              )
            },
            { passive: false }
          )
        }}
        tabindex="0"
        aria-label={props.ariaLabel ?? 'Animation timeline'}
        data-timeline-scroll
        class="min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--salp-accent)]"
        onKeyDown={event => {
          if (event.key === 'Escape' && (dragging || scrubbing !== null)) {
            event.preventDefault()
            cancel()
            return
          }
          props.onKeyDown?.(event)
          if (
            event.defaultPrevented ||
            (event.target as HTMLElement).closest(
              'input, textarea, select, [contenteditable="true"]'
            )
          )
            return
          if (event.key === '[' || event.key === ']') {
            const next = adjacentTimelineTime(
              allTimes(),
              props.currentTime,
              event.key === '[' ? 'previous' : 'next'
            )
            if (next !== null) {
              event.preventDefault()
              props.onSeek(next)
            }
          } else if (['+', '=', '-'].includes(event.key)) {
            event.preventDefault()
            zoom(props.zoom * (event.key === '-' ? 1 / 1.25 : 1.25))
          } else if (event.key === '0' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            zoom(1)
          } else if (['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
            event.preventDefault()
            const step = event.shiftKey ? 0.1 : (props.snapStep ?? 0.01)
            props.onSeek(
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? Math.max(0, props.duration)
                  : snapTimelineTime(
                      props.currentTime + (event.key === 'ArrowLeft' ? -step : step),
                      undefined,
                      props.duration
                    )
            )
          }
        }}
      >
        <div
          class="relative min-w-full"
          style={{ width: `${Math.max(MIN_ZOOM, props.zoom) * 100}%` }}
        >
          <div
            class="sticky top-0 z-30 grid border-b border-[var(--salp-border)] bg-[var(--salp-surface)]"
            style={columns}
          >
            <span class="sticky left-0 z-30 flex items-center gap-1 bg-[var(--salp-surface)] px-2 font-mono text-3xs tabular-nums text-[var(--salp-text-highlighted)]">
              <Show
                when={props.title}
                fallback={<Icon name="clock" size="xs" class="text-[var(--salp-text-dimmed)]" />}
              >
                <span class="min-w-0 flex-1 truncate font-sans font-semibold">{props.title}</span>
              </Show>
              {formatTimelineTime(preview()?.time ?? props.currentTime)}
            </span>
            <div
              ref={element => {
                ruler = element
              }}
              role="slider"
              tabindex="0"
              aria-label={props.playheadLabel ?? 'Animation playhead'}
              aria-valuemin={0}
              aria-valuemax={props.duration}
              aria-valuenow={props.currentTime}
              aria-valuetext={formatTimelineTime(props.currentTime)}
              class="relative h-6 cursor-col-resize touch-none select-none outline-none focus-visible:bg-[var(--salp-state-hover)]"
              onPointerDown={startScrub}
              onKeyDown={event => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                event.preventDefault()
                event.stopPropagation()
                const step = (event.shiftKey ? 2 : 1) * (props.snapStep ?? 0.05)
                props.onSeek(
                  snapTimelineTime(
                    props.currentTime + (event.key === 'ArrowRight' ? step : -step),
                    undefined,
                    props.duration
                  )
                )
              }}
            >
              <For each={ticks()}>
                {tick => (
                  <span
                    class="pointer-events-none absolute inset-y-0 border-s border-[var(--salp-border)]/80 ps-0.5 pt-0.5 font-mono text-4xs leading-none text-[var(--salp-text-muted)]"
                    style={{ left: `${ratio(tick) * 100}%` }}
                  >
                    {Number(tick.toFixed(2))}
                  </span>
                )}
              </For>
              <span
                data-slot="playhead-handle"
                class="pointer-events-none absolute bottom-0 z-10 -translate-x-1/2 rounded-t-sm bg-[var(--salp-accent)] px-1 font-mono text-4xs leading-[14px] text-[var(--salp-text-inverted)] shadow-sm"
                style={{ left: `${ratio(props.currentTime) * 100}%` }}
              >
                {props.currentTime.toFixed(2)}
              </span>
            </div>
          </div>
          <Show when={props.overviewMarkers}>
            {overview => (
              <div class="grid border-b border-[var(--salp-border)]/60" style={columns}>
                <span class="sticky left-0 z-20 flex items-center gap-1.5 truncate bg-[var(--salp-surface)] px-2 text-3xs font-medium text-[var(--salp-text-muted)]">
                  <Icon name="layers" size="xs" />
                  {props.overviewLabel ?? 'All keys'}
                </span>
                {lane('overview', () => props.overviewLabel ?? 'All keys', overview, true)}
              </div>
            )}
          </Show>
          <For each={sections()} keyed={section => section.group?.id ?? '__tracks'}>
            {section => (
              <section aria-label={section().group?.label}>
                <Show when={section().group}>
                  {group => (
                    <div class="h-5 border-b border-[var(--salp-border)]/40 bg-[var(--salp-surface-muted)]">
                      <button
                        type="button"
                        aria-expanded={group().expanded ? 'true' : 'false'}
                        onClick={() => props.onToggleGroup(group().id)}
                        class="sticky left-0 flex h-full select-none items-center gap-1 px-1.5 text-start text-2xs font-semibold text-[var(--salp-text-muted)] hover:text-[var(--salp-text)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none"
                        style={{ width: LABEL_WIDTH }}
                      >
                        <Icon
                          name={group().expanded ? 'chevron-down' : 'chevron-right'}
                          size="xs"
                        />
                        <span class="truncate">{group().label}</span>
                        <span class="ms-auto font-normal tabular-nums">
                          {group().count ?? section().tracks.length}
                        </span>
                      </button>
                    </div>
                  )}
                </Show>
                <Show when={!section().group || section().group!.expanded}>
                  <For each={section().tracks} keyed={track => track.id}>
                    {track => (
                      <div
                        class={classes(
                          'grid border-b border-[var(--salp-border)]/40',
                          track().selected && 'bg-[var(--salp-state-selected)]'
                        )}
                        style={columns}
                      >
                        <Show
                          when={track().selectable}
                          fallback={
                            <span class="sticky left-0 z-20 flex h-6 min-w-0 items-center gap-1.5 bg-[var(--salp-surface)] px-2 text-3xs text-[var(--salp-text-muted)]">
                              <Show when={track().icon}>
                                {icon => <Icon name={icon()} size="xs" class="shrink-0" />}
                              </Show>
                              <span class="truncate">{track().label}</span>
                            </span>
                          }
                        >
                          <button
                            type="button"
                            aria-pressed={track().selected ? 'true' : 'false'}
                            onClick={() => props.onSelectTrack(track().id)}
                            class={classes(
                              'sticky left-0 z-20 flex h-6 min-w-0 select-none items-center gap-1.5 bg-[var(--salp-surface)] px-2 text-start text-3xs hover:text-[var(--salp-text)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none',
                              track().selected
                                ? 'font-medium text-[var(--salp-accent)]'
                                : 'text-[var(--salp-text-muted)]'
                            )}
                          >
                            <Show when={track().icon}>
                              {icon => <Icon name={icon()} size="xs" class="shrink-0" />}
                            </Show>
                            <span class="truncate">{track().label}</span>
                          </button>
                        </Show>
                        {lane(
                          untrack(track).id,
                          () => track().label,
                          () => track().markers,
                          false,
                          track
                        )}
                      </div>
                    )}
                  </For>
                </Show>
              </section>
            )}
          </For>
          <div
            aria-hidden="true"
            class="pointer-events-none absolute bottom-0 top-6 z-20 w-px bg-[var(--salp-accent)]"
            style={{ left: playheadLeft(props.currentTime) }}
          />
          <Show when={preview()}>
            {active => (
              <div
                role="status"
                class="pointer-events-none absolute top-7 z-40 -translate-x-1/2 whitespace-nowrap rounded bg-[var(--salp-surface-inverted)] px-1.5 py-0.5 font-mono text-3xs text-[var(--salp-text-inverted)] shadow"
                style={{ left: playheadLeft(active().time) }}
              >
                {formatTimelineTime(active().from)} → {formatTimelineTime(active().time)}
              </div>
            )}
          </Show>
        </div>
      </div>
      <Show when={props.footer ?? true}>
        <div class="flex h-7 shrink-0 items-center gap-1 border-t border-[var(--salp-border)] px-2 font-mono text-3xs tabular-nums text-[var(--salp-text-muted)]">
          <span class="text-[var(--salp-text-highlighted)]">
            {formatTimelineTime(props.currentTime)}
          </span>
          <span>/ {formatTimelineTime(props.duration)}</span>
          <Show when={props.snapStep}>
            <span class="ms-2 truncate text-[var(--salp-text-dimmed)]">
              Snap {props.snapStep}s · hold Alt for free timing
            </span>
          </Show>
          <div class="ms-auto flex items-center gap-0.5">
            {props.footerActions}
            <ToolbarButton
              label="Zoom out timeline"
              icon="zoom-out"
              size="xs"
              shortcuts={['-']}
              disabled={props.zoom <= MIN_ZOOM}
              onClick={() => zoom(props.zoom / 1.25)}
            />
            <button
              type="button"
              aria-label="Reset timeline zoom"
              class="h-6 min-w-10 select-none rounded px-1 text-3xs hover:bg-[var(--salp-state-hover)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none"
              onClick={() => zoom(1)}
            >
              {Math.round(props.zoom * 100)}%
            </button>
            <ToolbarButton
              label="Zoom in timeline"
              icon="zoom-in"
              size="xs"
              shortcuts={['=']}
              disabled={props.zoom >= MAX_ZOOM}
              onClick={() => zoom(props.zoom * 1.25)}
            />
          </div>
        </div>
      </Show>
    </div>
  )
}

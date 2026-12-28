import { createMemo, createSignal, createEffect, For, Show, onSettled } from 'solid-js'
import { Portal } from '@solidjs/web'
import { sampleAt, SeriesPlot, type TimeSeriesData, type TimeSeriesStyle } from './time-series'
import { Icon } from './primitives'

const palette = [
  '--color-sky-400',
  '--color-teal-400',
  '--color-violet-400',
  '--color-amber-400',
  '--color-pink-400'
]
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })
const axis = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
export function formatMetric(value: number | string) {
  return typeof value === 'string' ? value : Number.isFinite(value) ? number.format(value) : '–'
}
export type TimeSeriesChartProps = {
  title: string
  icon?: string
  data: TimeSeriesData
  variant?: TimeSeriesStyle
  unit?: string
  target?: number
  secondsPerSample: number
  paused?: boolean
  colorOffset?: number
  /** The tick to show the values of, for charts that are inspected together. */
  cursor?: number | null
  onCursorChange?(tick: number | null): void
}

export function TimeSeriesChart(props: TimeSeriesChartProps) {
  let canvas!: HTMLCanvasElement
  let scratch: SeriesPlot | undefined
  let bases = new Float64Array(0)
  const [width, setWidth] = createSignal(0)
  const [height, setHeight] = createSignal(0)
  const [own, setOwn] = createSignal<number | null>(null)
  /** Where the pointer is on screen, for the values beside it. */
  const [pointer, setPointer] = createSignal<{ x: number; y: number } | null>(null)
  const variant = () => props.variant ?? 'line'
  const color = (i: number) => palette[(i + (props.colorOffset ?? 0)) % palette.length]!
  const plot = createMemo(() => {
    const data = props.data
    if (!scratch || scratch.totals.length !== data.capacity) {
      scratch = new SeriesPlot(data.capacity)
      bases = new Float64Array(data.capacity)
    }
    scratch.prepare(data, variant(), width(), props.target)
    return {
      data,
      plot: scratch,
      width: width(),
      height: height(),
      style: variant(),
      offset: props.colorOffset ?? 0
    }
  })
  onSettled(() => {
    const measure = () => {
      setWidth(canvas.clientWidth)
      setHeight(canvas.clientHeight)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const resize = new ResizeObserver(measure)
    resize.observe(canvas)
    return () => resize.disconnect()
  })
  createEffect(plot, ({ data, plot, width: w, height: h, style, offset }) => {
    if (!w || !h) return
    const context = canvas.getContext('2d')
    if (!context) return
    const ratio = window.devicePixelRatio || 1
    if (canvas.width !== Math.round(w * ratio)) canvas.width = Math.round(w * ratio)
    if (canvas.height !== Math.round(h * ratio)) canvas.height = Math.round(h * ratio)
    context.setTransform(ratio, 0, 0, ratio, 0, 0)
    context.clearRect(0, 0, w, h)
    const css = getComputedStyle(canvas)
    const { indices, length, max } = plot
    const { start, end, capacity, columns } = data
    const bars = style === 'stacked-bar'
    const span = Math.max(1, end - start)
    const y = (n: number) => h - (h * n) / max
    const step = w / Math.max(1, length)
    const bar = Math.min(16, step * 0.72)
    bases.fill(0, 0, length)
    for (let c = 0; c < columns.length; c++) {
      const samples = columns[c]!.samples
      if (style === 'line' && c > 0) plot.select(start, end, w, false, samples)
      const ink = css.getPropertyValue(palette[(c + offset) % palette.length]!).trim()
      context.fillStyle = ink
      context.strokeStyle = ink
      context.lineWidth = 1.6
      context.lineJoin = 'round'
      context.beginPath()
      let drawing = false
      let lastX = 0,
        lastY = 0
      for (let i = 0; i < plot.length; i++) {
        const offset = indices[i]!
        const value = samples[(start + offset) % capacity]!
        if (!Number.isFinite(value)) continue
        const base = style === 'line' ? 0 : bases[i]!
        const top = base + value
        if (style !== 'line') bases[i] = top
        if (bars) {
          context.fillRect(step * (i + 0.5) - bar / 2, y(top), bar, (h * value) / max)
          continue
        }
        lastX = start === end ? w : (w * offset) / span
        lastY = y(top)
        if (drawing) context.lineTo(lastX, lastY)
        else context.moveTo(lastX, lastY)
        drawing = true
      }
      if (bars) continue
      context.stroke()
      if (drawing && columns.length === 1) {
        context.lineTo(lastX, h)
        context.lineTo(0, h)
        const gradient = context.createLinearGradient(0, 0, 0, h)
        gradient.addColorStop(0, ink)
        gradient.addColorStop(1, 'transparent')
        context.fillStyle = gradient
        context.globalAlpha = 0.28
        context.fill()
        context.globalAlpha = 1
      }
      if (drawing) {
        context.beginPath()
        context.fillStyle = ink
        context.arc(Math.min(w - 3, lastX), lastY, 2.7, 0, 2 * Math.PI)
        context.fill()
      }
    }
  })
  const bars = () => variant() === 'stacked-bar'
  /** The inspected tick, while the chart still shows it. */
  const cursor = createMemo(() => {
    const tick = props.cursor === undefined ? own() : props.cursor
    return tick !== null && tick >= props.data.start && tick <= props.data.end ? tick : null
  })
  const inspect = (event: PointerEvent | null) => {
    const position = event && width() ? Math.min(1, Math.max(0, event.offsetX / width())) : null
    const current = plot()
    const tick =
      position === null ? null : current.plot.tickAt(current.data, position, width(), variant())
    setPointer(event && tick !== null ? { x: event.clientX, y: event.clientY } : null)
    setOwn(tick)
    props.onCursorChange?.(tick)
  }
  const tick = () => cursor() ?? props.data.end
  const headline = () =>
    sampleAt(
      props.data,
      variant() === 'line' && props.data.columns.length === 1
        ? props.data.columns[0]!.samples
        : plot().plot.totals,
      tick()
    )
  const left = () => `${100 * plot().plot.positionOf(props.data, cursor()!, bars())}%`
  /** Every series at the inspected tick, with where its line is. */
  const inspected = createMemo(() => {
    const at = cursor()
    if (at === null) return []
    let base = 0
    return props.data.columns.map((series, i) => {
      const value = sampleAt(props.data, series.samples, at)
      const top = variant() === 'line' ? value : (base += value || 0)
      return { label: series.label, value, color: `var(${color(i)})`, top }
    })
  })
  const ago = () => props.data.end - tick()
  const duration = (samples: number) => {
    const s = samples * props.secondsPerSample
    if (s < 59.5) return formatMetric(s >= 10 ? Math.round(s) : s) + 's'
    const whole = Math.round(s)
    return `${Math.floor(whole / 60)}m` + (whole % 60 ? ` ${whole % 60}s` : '')
  }
  return (
    <>
      <div class="flex items-center gap-2">
        <Show when={props.icon}>
          <Icon name={props.icon!} size={15} class="text-[var(--salp-text-muted)]" />
        </Show>
        <h3 class="min-w-0 flex-1 truncate font-medium text-[var(--salp-text-highlighted)]">
          {props.title}
        </h3>
        <Show when={props.data.end >= 0}>
          <Show when={variant() !== 'line' || props.data.columns.length === 1}>
            <strong class="text-lg leading-5 font-semibold tracking-tight text-[var(--salp-text-highlighted)] tabular-nums">
              {formatMetric(headline())}
            </strong>
          </Show>
          <Show when={props.unit}>
            <span class="text-[11px] text-[var(--salp-text-muted)]">{props.unit}</span>
          </Show>
        </Show>
      </div>
      <div class="relative mt-3 mb-1.5 min-h-12 flex-1 ms-9 text-[10px] text-[var(--salp-text-muted)] tabular-nums">
        <For each={[0, 0.5, 1]}>
          {part => (
            <div
              class="absolute inset-x-0 border-t border-dashed border-[var(--salp-border)]"
              style={{ top: part * 100 + '%' }}
            >
              <span class="absolute -start-9 -translate-y-1/2">
                {axis.format(plot().plot.max * (1 - part))}
              </span>
            </div>
          )}
        </For>
        <canvas
          ref={canvas}
          aria-label={props.title}
          class="absolute inset-0 size-full cursor-crosshair"
          onPointerMove={inspect}
          onPointerLeave={() => inspect(null)}
        />
        <Show when={cursor() !== null}>
          <div
            class="pointer-events-none absolute inset-y-0 border-l border-[var(--salp-text-muted)]"
            style={{ left: left() }}
          />
          <Show when={!bars()}>
            <For each={inspected()}>
              {series => (
                <Show when={Number.isFinite(series.value)}>
                  <span
                    class="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-[var(--salp-surface)]"
                    style={{
                      left: left(),
                      top: `${100 * (1 - series.top / plot().plot.max)}%`,
                      background: series.color
                    }}
                  />
                </Show>
              )}
            </For>
          </Show>
        </Show>
        <Show when={cursor() !== null && pointer()}>
          {at => (
            <Portal>
              <div
                role="status"
                class="pointer-events-none fixed z-50 min-w-28 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] px-2.5 py-1.5 text-2xs text-[var(--salp-text)] tabular-nums shadow-lg"
                style={{
                  left: `${at().x}px`,
                  top: `${at().y}px`,
                  transform: `translate(${at().x > window.innerWidth / 2 ? 'calc(-100% - 12px)' : '12px'}, ${at().y > window.innerHeight / 2 ? 'calc(-100% - 8px)' : '8px'})`
                }}
              >
                <div class="mb-0.5 text-[var(--salp-text-muted)]">
                  {ago() ? `${duration(ago())} ago` : 'Now'}
                </div>
                <For each={inspected().slice(0, 12)}>
                  {series => (
                    <div class="flex items-center gap-1.5">
                      <span class="size-2 rounded-full" style={{ background: series.color }} />
                      <span class="flex-1 pe-3">{series.label}</span>
                      <strong class="font-semibold text-[var(--salp-text-highlighted)]">
                        {formatMetric(series.value)}
                      </strong>
                      <Show when={props.unit}>
                        <span class="text-[var(--salp-text-muted)]">{props.unit}</span>
                      </Show>
                    </div>
                  )}
                </For>
                <Show when={variant() !== 'line' && inspected().length > 1}>
                  <div class="mt-0.5 flex gap-1.5 border-t border-[var(--salp-border)] pt-0.5">
                    <span class="flex-1 pe-3">Total</span>
                    <strong class="font-semibold text-[var(--salp-text-highlighted)]">
                      {formatMetric(headline())}
                    </strong>
                    <Show when={props.unit}>
                      <span class="text-[var(--salp-text-muted)]">{props.unit}</span>
                    </Show>
                  </div>
                </Show>
              </div>
            </Portal>
          )}
        </Show>
        <Show when={props.target != null}>
          <div
            class="pointer-events-none absolute inset-x-0 border-t border-dashed border-[var(--salp-warning)]"
            style={{ top: 100 * (1 - props.target! / plot().plot.max) + '%' }}
          >
            <span class="absolute end-0 -translate-y-1/2 rounded bg-[var(--salp-surface)] px-1 text-[var(--salp-warning)]">
              Target {props.target} {props.unit}
            </span>
          </div>
        </Show>
      </div>
      <div class="ms-9 flex justify-between text-[10px] text-[var(--salp-text-muted)]">
        <span>−{duration(props.data.end - props.data.start)}</span>
        <span>{props.paused ? 'Paused' : 'Now'}</span>
      </div>
      <Show when={props.data.columns.length > 1}>
        <div class="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
          <For each={props.data.columns.slice()}>
            {(series, i) => (
              <span class="inline-flex items-center gap-1.5">
                <span class="size-2 rounded-full" style={{ background: `var(${color(i())})` }} />
                {series.label}
                <span class="text-[var(--salp-text-muted)] tabular-nums">
                  {formatMetric(sampleAt(props.data, series.samples, tick()))}
                </span>
              </span>
            )}
          </For>
        </div>
      </Show>
    </>
  )
}

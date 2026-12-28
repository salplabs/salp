import { createMemo, createSignal, createEffect, For, Show, onSettled } from 'solid-js'
import { SeriesPlot, type TimeSeriesData, type TimeSeriesStyle } from './time-series'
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
}

export function TimeSeriesChart(props: TimeSeriesChartProps) {
  let canvas!: HTMLCanvasElement
  let scratch: SeriesPlot | undefined
  let bases = new Float64Array(0)
  const [width, setWidth] = createSignal(0)
  const [height, setHeight] = createSignal(0)
  const [cursor, inspect] = createSignal<number | null>(null)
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
  const offset = () => {
    const position = cursor()
    if (position === null) return 0
    const span = props.data.end - props.data.start
    return variant() === 'stacked-bar'
      ? span - plot().plot.barIndex(position)
      : Math.round((1 - position) * span)
  }
  const slot = () => (props.data.end - offset()) % props.data.capacity
  const headline = () =>
    variant() === 'line' && props.data.columns.length === 1
      ? props.data.columns[0]!.samples[slot()]!
      : plot().plot.totals[slot()]!
  const duration = (samples: number) => {
    const s = samples * props.secondsPerSample
    return s >= 60
      ? formatMetric(Math.round(s / 6) / 10) + 'm'
      : formatMetric(s >= 1 ? Math.round(s) : s) + 's'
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
          onPointerMove={e => inspect(Math.min(1, Math.max(0, e.offsetX / width())))}
          onPointerLeave={() => inspect(null)}
        />
        <Show when={cursor() !== null}>
          <div
            class="pointer-events-none absolute inset-y-0 border-l border-[var(--salp-text-muted)]"
            style={{ left: cursor()! * 100 + '%' }}
          />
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
        <span>
          {cursor() !== null ? '−' + duration(offset()) : props.paused ? 'Paused' : 'Now'}
        </span>
      </div>
      <Show when={props.data.columns.length > 1}>
        <div class="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
          <For each={props.data.columns.slice()}>
            {(series, i) => (
              <span class="inline-flex items-center gap-1.5">
                <span
                  class="size-2 rounded-full"
                  style={{ background: 'var(' + color(i()) + ')' }}
                />
                {series.label}
                <span class="text-[var(--salp-text-muted)] tabular-nums">
                  {formatMetric(series.samples[slot()]!)}
                </span>
              </span>
            )}
          </For>
        </div>
      </Show>
    </>
  )
}

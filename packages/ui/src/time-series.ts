export type TimeSeriesColumn = { label: string; samples: Float64Array }
export type TimeSeriesData = {
  columns: readonly TimeSeriesColumn[]
  start: number
  end: number
  capacity: number
}

// Consecutive samples use their sequence number as the ring index. Columns
// are resolved once per batch. A snapshot borrows the buffers until the next write.
export class TimeSeriesBuffer {
  private columns: TimeSeriesColumn[] = []
  private start = 0
  private end = -1
  constructor(
    readonly capacity: number,
    readonly maxSeries = 32
  ) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0)
      throw new RangeError('Expected positive history capacity')
  }
  write(
    end: number,
    rows: readonly { label: string; values: readonly (string | number)[] }[],
    scalar = 1
  ) {
    if (!Number.isSafeInteger(end) || end < 0 || end < this.end) return
    let length = 0
    for (const row of rows) length = Math.max(length, row.values.length)
    if (!length) return
    const first = Math.max(0, end - Math.min(this.capacity, length) + 1)
    if (this.end < 0) this.start = first
    this.start = Math.max(this.start, end - this.capacity + 1)
    const begin = Math.max(this.start, this.end + 1)
    if (end >= begin) {
      const offset = begin % this.capacity
      const limit = offset + end - begin + 1
      for (const { samples } of this.columns) {
        samples.fill(NaN, offset, limit)
        if (limit > this.capacity) samples.fill(NaN, 0, limit - this.capacity)
      }
    }
    this.end = end
    for (const { label, values } of rows) {
      let column: TimeSeriesColumn | undefined
      for (const existing of this.columns)
        if (existing.label === label) {
          column = existing
          break
        }
      if (!column) {
        if (this.columns.length >= this.maxSeries) continue
        column = { label, samples: new Float64Array(this.capacity).fill(NaN) }
        this.columns.push(column)
      }
      const samples = column.samples
      for (let tick = Math.max(this.start, end - values.length + 1); tick <= end; tick++) {
        const value = values[values.length - 1 - end + tick]
        if (typeof value === 'number' && Number.isFinite(value))
          samples[tick % this.capacity] = value * scalar
      }
    }
  }
  snapshot(): TimeSeriesData {
    return { start: this.start, end: this.end, capacity: this.capacity, columns: this.columns }
  }
}

/** Not every tick reports every value, so this takes the closest one within a second. */
export function sampleAt(
  { start, end, capacity }: TimeSeriesData,
  samples: Float64Array,
  tick: number
) {
  for (let distance = 0; distance <= 20; distance++)
    for (const near of [tick - distance, tick + distance]) {
      const value = samples[near % capacity]!
      if (near >= start && near <= end && Number.isFinite(value)) return value
    }
  return NaN
}

export type TimeSeriesStyle = 'line' | 'stacked-line' | 'stacked-bar'

// Pick actual samples, including the other series at the time of a spike.
// The same scratch space serves every refresh and resize.
export class SeriesPlot {
  readonly totals: Float64Array
  readonly indices: Uint32Array
  length = 0
  max = 1
  constructor(capacity: number) {
    this.totals = new Float64Array(capacity)
    this.indices = new Uint32Array(capacity)
  }
  prepare(
    { start, end, columns, capacity }: TimeSeriesData,
    style: TimeSeriesStyle,
    width: number,
    target = 0
  ) {
    const { totals } = this
    totals.fill(NaN)
    let peak = target
    for (const { samples } of columns) {
      for (let i = start; i <= end; i++) {
        const slot = i % capacity
        const value = samples[slot]!
        if (!Number.isFinite(value)) continue
        const sum =
          style === 'line' ? Math.max(value, totals[slot]! || 0) : (totals[slot]! || 0) + value
        totals[slot] = sum
        if (sum > peak) peak = sum
      }
    }
    const step = 10 ** Math.floor(Math.log10(peak || 1) - 0.6)
    this.max = peak ? Math.ceil((peak * 1.04) / step) * step : 1
    this.select(
      start,
      end,
      width,
      style === 'stacked-bar',
      style === 'line' ? columns[0]?.samples : totals
    )
  }

  // Independent lines have different extrema. Reuse the index buffer for
  // each line, while stacked series share the ticks chosen from their sum.
  select(
    start: number,
    end: number,
    width: number,
    bars: boolean,
    values: Float64Array = this.totals
  ) {
    const count = end - start + 1
    const capacity = values.length
    const bins = Math.max(1, Math.min(count, Math.floor(width / (bars ? 5 : 2))))
    const indices = this.indices
    this.length = 0
    if (!count) return
    for (let bin = 0; bin < bins; bin++) {
      const from = start + Math.floor((bin * count) / bins)
      const to = start + Math.floor(((bin + 1) * count) / bins)
      let low = from,
        high = from
      for (let i = from + 1; i < to; i++) {
        if (
          !Number.isFinite(values[high % capacity]) ||
          values[i % capacity]! > values[high % capacity]!
        )
          high = i
        if (
          !Number.isFinite(values[low % capacity]) ||
          values[i % capacity]! <= values[low % capacity]!
        )
          low = i
      }
      if (bars) indices[this.length++] = high - start
      else {
        indices[this.length++] = Math.min(low, high) - start
        if (low !== high) indices[this.length++] = Math.max(low, high) - start
      }
    }
  }

  /**
   * The tick to inspect at `position`, 0 to 1. A pixel covers several ticks, so
   * this takes the one that stands out most from those around it: a spike or a
   * drop is one tick wide.
   */
  tickAt(
    { start, end, columns }: TimeSeriesData,
    position: number,
    width: number,
    style: TimeSeriesStyle
  ) {
    if (end < start) return null
    if (style === 'stacked-bar') return start + this.barIndex(position)
    const center = Math.round(start + position * (end - start))
    const reach = Math.ceil(((end - start) / Math.max(1, width)) * 1.5)
    let best = center,
      furthest = 0
    for (const samples of style === 'line'
      ? columns.map(column => column.samples)
      : [this.totals]) {
      const around: number[] = []
      for (
        let tick = Math.max(start, center - reach * 8);
        tick <= Math.min(end, center + reach * 8);
        tick++
      ) {
        const value = samples[tick % samples.length]!
        if (Number.isFinite(value)) around.push(value)
      }
      const usual = around.sort((a, b) => a - b)[around.length >> 1]!
      const distance = (tick: number) => Math.abs(samples[tick % samples.length]! - usual)
      // Where nothing stands out, stay under the pointer.
      if (distance(center) > furthest) {
        best = center
        furthest = distance(center)
      }
      for (
        let tick = Math.max(start, center - reach);
        tick <= Math.min(end, center + reach);
        tick++
      )
        if (distance(tick) > furthest) {
          best = tick
          furthest = distance(tick)
        }
    }
    return best
  }

  /** Where `tick` is drawn, 0 to 1. */
  positionOf({ start, end }: TimeSeriesData, tick: number, bars: boolean) {
    if (!bars) return end === start ? 1 : (tick - start) / (end - start)
    const bar = Math.floor(((tick - start) * this.length) / (end - start + 1))
    return (bar + 0.5) / Math.max(1, this.length)
  }

  barIndex(position: number) {
    return this.indices[Math.min(this.length - 1, Math.floor(position * this.length))] ?? 0
  }
}

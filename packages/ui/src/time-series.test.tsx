import { fireEvent, render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { describe, it, expect } from 'vite-plus/test'
import { TimeSeriesBuffer, SeriesPlot } from './time-series'
import { MetricTable } from './metric-table'
import { TimeSeriesChart } from './time-series-chart'

describe('time series', () => {
  it('reuses columns across overlap, gaps, wraparound and oversized batches', () => {
    const buffer = new TimeSeriesBuffer(4, 2)
    buffer.write(4, [{ label: 'A', values: [1, 2, 3, 4] }])
    const a = buffer.snapshot().columns[0]!.samples
    buffer.write(5, [
      { label: 'A', values: [40, 50] },
      { label: 'B', values: [3] }
    ])
    expect([...a]).toEqual([40, 50, 2, 3])
    buffer.write(8, [
      { label: 'B', values: [4] },
      { label: 'C', values: [9] }
    ])
    expect([...a]).toEqual([NaN, 50, NaN, NaN])
    buffer.write(20, [{ label: 'A', values: [1, 2, 3, 4, 5] }])
    const data = buffer.snapshot()
    expect(data.columns).toHaveLength(2)
    expect(data.columns[0]!.samples).toBe(a)
    expect([...a]).toEqual([5, 2, 3, 4])
    expect(data.start).toBe(17)
  })
  it('retains a spike beneath a larger independent line', () => {
    const buffer = new TimeSeriesBuffer(6)
    buffer.write(5, [
      { label: 'allocated', values: [100, 100, 100, 100, 100, 100] },
      { label: 'used', values: [1, 1, 7, 1, 1, 1] }
    ])
    const data = buffer.snapshot()
    const plot = new SeriesPlot(6)
    plot.prepare(data, 'line', 2)
    plot.select(data.start, data.end, 2, false, data.columns[1]!.samples)
    expect(plot.indices.subarray(0, plot.length)).toContain(2)
    expect(plot.max).toBeGreaterThanOrEqual(100)
  })
  it('keeps spikes and their matching stack at low resolution', () => {
    const buffer = new TimeSeriesBuffer(2400)
    const values = Array(2400).fill(1)
    values[123] = 70
    buffer.write(2399, [
      { label: 'A', values },
      { label: 'B', values: Array(2400).fill(2) }
    ])
    const plot = new SeriesPlot(2400)
    plot.prepare(buffer.snapshot(), 'stacked-line', 80, 50)
    expect(plot.length).toBeLessThanOrEqual(80)
    expect(plot.indices.subarray(0, plot.length)).toContain(123)
    expect(plot.totals[123]).toBe(72)
    plot.prepare(buffer.snapshot(), 'stacked-bar', 80)
    expect(plot.length).toBe(16)
    expect(plot.indices[0]).toBe(123)
    expect(plot.barIndex(0.03)).toBe(123)
    expect(plot.barIndex(1)).toBe(plot.indices[15])
    // Pointing near a spike finds it, even where a pixel covers 30 ticks.
    plot.prepare(buffer.snapshot(), 'stacked-line', 80)
    expect(plot.tickAt(buffer.snapshot(), 0.055, 80, 'stacked-line')).toBe(123)
    expect(plot.positionOf(buffer.snapshot(), 123, false)).toBeCloseTo(123 / 2399)
    // So does pointing near a drop, such as in the frame rate.
    // The level may change later, and another line may run above it.
    for (const [before, after, outlier] of [
      [60, 60, 5],
      [60, 20, 25],
      [5, 40, 30],
      [5, 40, 50]
    ] as const) {
      const rate = new TimeSeriesBuffer(2400)
      const values: number[] = Array.from({ length: 2400 }, (_, tick) =>
        tick < 600 ? before : after
      )
      values[123] = outlier
      rate.write(2399, [
        { label: 'Above', values: Array(2400).fill(100) },
        { label: 'FPS', values }
      ])
      expect(new SeriesPlot(2400).tickAt(rate.snapshot(), 0.055, 80, 'line')).toBe(123)
    }
    const view = render(() => (
      <TimeSeriesChart
        title="Duration"
        variant="stacked-line"
        unit="ms"
        target={50}
        data={buffer.snapshot()}
        secondsPerSample={0.05}
      />
    ))
    expect(view.getByLabelText('Duration')).toBeTruthy()
    expect(view.getByText('Target 50 ms')).toBeTruthy()
    view.unmount()
  })
  it('renders only the visible table window and searches all rows', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({ label: 'Item ' + i, values: [i] }))
    const view = render(() => <MetricTable title="Requests" rows={rows} />)
    expect(view.container.querySelectorAll('tr').length).toBeLessThan(25)
    const input = view.getByRole('searchbox', { name: 'Search rows' })
    fireEvent.input(input, { target: { value: 'Item 1999' } })
    flush()
    expect(view.getByText('Item 1999')).toBeTruthy()
    expect(view.queryByText('Item 0')).toBeNull()
    view.unmount()
  })
})

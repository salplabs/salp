import { describe, it, expect } from 'vitest'
import { tabs, update, emptyData } from './performance'

const packet = (stats: unknown[], tick = 10) => ({ event: { type: 'StatEvent2', tick, stats } })
describe('Minecraft performance', () => {
  it('decodes nested dimension counts, converts tick units and bounds history', () => {
    const groups = tabs(null)
    const frame = packet([
      {
        name: 'chunks',
        children: [
          {
            name: 'Overworld',
            children: [
              { name: 'loaded', values: [2726] },
              { name: 'loading', values: [1014] }
            ]
          }
        ]
      },
      { name: 'server_tick_timings', children: [{ name: 'script_tick', values: [581, 677] }] }
    ])
    const chunks = update(groups.get('World')![1]!, emptyData(), [frame]).series
    expect(chunks.columns[0]?.label).toBe('Overworld')
    expect(chunks.columns[0]?.samples[10]).toBe(2726)
    const timing = update(groups.get('Timing')![0]!, emptyData(), [frame, frame]).series
    expect([timing.start, timing.end]).toEqual([9, 10])
    expect(Array.from(timing.columns[0]!.samples.slice(9, 11))).toEqual([0.581, 0.677])
    const data = update(groups.get('World')![0]!, emptyData(), [
      packet([{ name: 'entities', values: Array(3000).fill(3) }], 3000)
    ])
    expect(data.series.end - data.series.start + 1).toBe(2400)
  })
  it('does not let invalid collector names break all subscriptions', () => {
    const groups = tabs({
      event: {
        descriptors: [{ name: 'Invalid', stat_group_id: 'x'.repeat(513), display_type: 'table' }]
      }
    })
    expect(groups.has('Invalid')).toBe(false)
    expect(groups.has('World')).toBe(true)
  })
  it('ignores legacy string rows in script charts before consuming the series limit', () => {
    const view = {
      name: 'Scripts',
      stat_group_id: 'scripting_stats_root',
      display_type: 'stacked_line_chart'
    }
    const rows = Array.from({ length: 32 }, (_, i) => ({
      name: 'Task ' + i,
      values: ['running', 7]
    }))
    const frame = packet([
      { name: view.stat_group_id, children: [...rows, { name: 'work', values: [42] }] }
    ])
    const data = update(view, emptyData(), [frame])
    expect(data.series.columns.map(column => column.label)).toEqual(['Work'])
    expect(data.series.columns[0]!.samples[10]).toBe(42)
  })
  it('keeps incremental table rows and uses the latest value in single-column tables', () => {
    const view = { name: 'Scripts', stat_group_id: 'scripting_stats_root', display_type: 'table' }
    const frames = ['a', 'b'].map(name =>
      packet([{ name: 'scripting_stats_root', children: [{ name, values: [1, 2] }] }])
    )
    expect(update(view, emptyData(), frames).rows).toEqual([
      { label: 'a', values: [2] },
      { label: 'b', values: [2] }
    ])
  })
  it('groups new schema views and separates script tables with the same root', () => {
    const groups = tabs({
      event: {
        descriptors: ['Tasks', 'Jobs'].map(statistic_id => ({
          name: 'Scripts',
          stat_group_id: 'scripting_stats_root',
          statistic_id,
          display_type: 'multi_column_table'
        }))
      }
    })
    const views = groups.get('Scripts')!
    const frame = packet([
      {
        name: 'scripting_stats_root',
        children: [
          {
            name: 'Tasks',
            should_aggregate: true,
            children: [{ name: 'test', values: ['active', 7] }]
          }
        ]
      }
    ])
    expect(update(views[0]!, emptyData(), [frame]).rows).toEqual([
      { label: 'test', values: ['active', 7] }
    ])
    expect(update(views[1]!, emptyData(), [frame]).rows).toEqual([])
  })
})

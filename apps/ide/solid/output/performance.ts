import { TimeSeriesBuffer, type TimeSeriesData, type MetricRow } from '@salpland/ui'
/** The schema and the stat tree are supplied by the connected game. */
export type View = {
  name: string
  stat_group_id: string
  display_type: string
  title?: string
  data_source?: string
  statistic_id?: string
  statistic_ids?: string[]
  target_value?: number
  y_label?: string
  key_label?: string
  value_labels?: string[]
  value_scalar?: number
}
export type Data = { rows: MetricRow[]; history: TimeSeriesBuffer; series: TimeSeriesData }
export function emptyData(): Data {
  const history = new TimeSeriesBuffer(2400)
  return { rows: [], history, series: history.snapshot() }
}

// Bedrock sends these groups even before protocol 9 added SchemaEvent.
const defaults: View[] = [
  { name: 'World', title: 'Entities', stat_group_id: 'entities', display_type: 'line_chart' },
  {
    name: 'World',
    title: 'Loaded chunks',
    stat_group_id: 'chunks',
    statistic_id: 'loaded',
    display_type: 'stacked_line_chart'
  },
  {
    name: 'Timing',
    title: 'Server tick',
    stat_group_id: 'server_tick_timings',
    display_type: 'stacked_line_chart',
    value_scalar: 0.001,
    y_label: 'ms',
    target_value: 50
  },
  {
    name: 'Timing',
    title: 'Commands per tick',
    stat_group_id: 'commands',
    display_type: 'stacked_bar_chart'
  },
  {
    name: 'Memory',
    title: 'Game memory',
    stat_group_id: 'app_memory',
    statistic_id: 'used',
    display_type: 'line_chart',
    value_scalar: 1e-6,
    y_label: 'MB'
  },
  {
    name: 'Memory',
    title: 'Script memory',
    stat_group_id: 'runtime_memory',
    display_type: 'line_chart',
    value_scalar: 1e-6,
    y_label: 'MB'
  },
  {
    name: 'Network',
    title: 'Packets per tick',
    stat_group_id: 'packets',
    statistic_ids: ['sent', 'received'],
    display_type: 'line_chart'
  },
  {
    name: 'Network',
    title: 'Bandwidth',
    stat_group_id: 'packets',
    statistic_ids: ['sent_bytes', 'received_bytes'],
    display_type: 'line_chart',
    value_scalar: 0.001,
    y_label: 'KB'
  },
  {
    name: 'Client',
    title: 'Frame rate',
    data_source: 'client',
    stat_group_id: 'client_frame_timings',
    statistic_id: 'avg_fps',
    display_type: 'line_chart',
    y_label: 'FPS'
  },
  {
    name: 'Client',
    title: 'Client memory',
    data_source: 'client',
    stat_group_id: 'client_memory',
    display_type: 'table',
    value_scalar: 1e-6,
    key_label: 'Area',
    value_labels: ['MB']
  }
]
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object'
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(x => typeof x === 'string')
export function tabs(schema: Record<string, unknown> | null) {
  const groups = new Map<string, View[]>()
  const descriptors = object(schema?.event) ? schema.event.descriptors : null
  const views: View[] = []
  if (Array.isArray(descriptors))
    for (const d of descriptors.slice(0, 128)) {
      if (
        !object(d) ||
        typeof d.name !== 'string' ||
        typeof d.stat_group_id !== 'string' ||
        typeof d.display_type !== 'string' ||
        !d.name ||
        d.stat_group_id.length > 512 ||
        !d.stat_group_id
      )
        continue
      const text = (key: string) => (typeof d[key] === 'string' ? d[key] : undefined)
      views.push({
        name: d.name,
        stat_group_id: d.stat_group_id,
        display_type: d.display_type,
        title: text('title'),
        data_source: text('data_source'),
        y_label: text('y_label'),
        key_label: text('key_label'),
        statistic_id: text('statistic_id'),
        statistic_ids: strings(d.statistic_ids) ? d.statistic_ids : undefined,
        value_labels:
          strings(d.value_labels) && d.value_labels.length
            ? d.value_labels
            : [text('y_label') || 'Value'],
        target_value: typeof d.target_value === 'number' ? d.target_value : undefined,
        value_scalar: typeof d.value_scalar === 'number' ? d.value_scalar : undefined
      })
    }
  // Keep the built-in tab order stable when a schema arrives after setup.
  for (const base of defaults) {
    if (!groups.has(base.name)) groups.set(base.name, [])
    if (!views.some(v => v.name === base.name)) groups.get(base.name)!.push(base)
  }
  for (const view of views) {
    const group = groups.get(view.name) ?? []
    group.push(view)
    groups.set(view.name, group)
  }
  return groups
}
export const isTable = (view: View) => view.display_type.endsWith('table')
export const pretty = (s: string) => s.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase())

// Use a single path stack for the packet. Chart columns borrow the wire arrays
// until write() has copied the new samples into their fixed-size buffers.
export function update(view: View, data: Data, frames: Record<string, unknown>[]): Data {
  const group = view.stat_group_id
  const id = view.statistic_id
  const script = group === 'scripting_stats_root'
  const table = isTable(view)
  const path: string[] = []
  const batch: MetricRow[] = []
  let rows = data.rows
  let changed = false
  function visit(nodes: unknown[], parent: number) {
    for (const node of nodes) {
      if (batch.length >= (table ? 2000 : 32) || path.length > 32) return
      if (!object(node) || typeof node.name !== 'string') continue
      const root = parent < 0 && node.name === group ? path.length : parent
      path.push(node.name)
      const flatScript = script && path.length === root + 2 && view.display_type !== 'line_chart'
      if (
        root >= 0 &&
        Array.isArray(node.values) &&
        node.values.length &&
        (table || node.values.every(Number.isFinite)) &&
        (!id || flatScript || (script ? path[root + 1] === id : path.includes(id))) &&
        (!view.statistic_ids?.length || view.statistic_ids.includes(node.name))
      ) {
        let label = ''
        for (let i = 0; i < path.length; i++) {
          const part = path[i]!
          if (i !== root && part !== 'client_stats' && part !== id)
            label += (label ? ' / ' : '') + part
        }
        let values = node.values
        if (table) {
          if (view.display_type === 'table') values = [values.at(-1)]
          values = values.map(n =>
            typeof n === 'number' ? n * (view.value_scalar ?? 1) : typeof n === 'string' ? n : ''
          )
        }
        batch.push({ label: table ? label || node.name : pretty(label || node.name), values })
      }
      if (Array.isArray(node.children)) visit(node.children, root)
      path.pop()
    }
  }
  for (const frame of frames) {
    const event = frame.event
    if (
      !object(event) ||
      event.type !== 'StatEvent2' ||
      typeof event.tick !== 'number' ||
      !Array.isArray(event.stats)
    )
      continue
    batch.length = 0
    visit(event.stats, -1)
    if (!batch.length) continue
    changed = true
    if (!table) data.history.write(event.tick, batch, view.value_scalar)
    else if (script || view.display_type === 'dynamic_properties_table') {
      const byName = new Map(rows.map(row => [row.label, row]))
      for (const row of batch) byName.set(row.label, row)
      rows = [...byName.values()].slice(-2000)
    } else rows = batch.slice()
  }
  return changed ? { rows, history: data.history, series: data.history.snapshot() } : data
}

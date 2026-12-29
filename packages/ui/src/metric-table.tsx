import { createMemo, createSignal, For, Show, onSettled, untrack } from 'solid-js'
import { Input } from './controls/text-fields'
import { Icon } from './primitives'
import { panelWindow } from './panel-window'
import { formatMetric } from './time-series-chart'

export type MetricRow = { label: string; values: readonly (string | number)[] }
export type MetricTableProps = {
  title: string
  icon?: string
  rows: readonly MetricRow[]
  keyLabel?: string
  valueLabels?: readonly string[]
  empty?: string
}
const rowHeight = 28
export function MetricTable(props: MetricTableProps) {
  const [query, search] = createSignal('')
  const [top, scroll] = createSignal(0)
  const [height, resize] = createSignal(180)
  let viewport!: HTMLDivElement
  const rows = createMemo(() => {
    const q = query().trim().toLowerCase()
    return q
      ? props.rows.filter(
          row =>
            row.label.toLowerCase().includes(q) ||
            row.values.some(value => String(value).toLowerCase().includes(q))
        )
      : props.rows
  })
  const range = createMemo(() => panelWindow(rows().length, rowHeight, top(), height(), 3, true))
  onSettled(() => {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      // Hiding the table makes the browser forget its position.
      if (!untrack(height)) viewport.scrollTop = untrack(top)
      resize(viewport.clientHeight)
    })
    observer.observe(viewport)
    return () => observer.disconnect()
  })
  return (
    <>
      <div class="mb-1 flex items-center gap-2">
        <Show when={props.icon}>
          <Icon name={props.icon!} size={15} class="text-[var(--salp-text-muted)]" />
        </Show>
        <h3 class="min-w-0 flex-1 truncate font-medium text-[var(--salp-text-highlighted)]">
          {props.title}
        </h3>
        <Input
          size="xs"
          class="w-40 max-w-1/2"
          type="search"
          ariaLabel="Search rows"
          placeholder="Search rows"
          value={query()}
          onValueChange={value => {
            viewport.scrollTop = 0
            scroll(0)
            search(value)
          }}
          leading={<Icon name="search" size={13} />}
          clearable
        />
      </div>
      <div
        ref={viewport}
        class="min-h-16 flex-1 overflow-auto"
        onScroll={e => scroll(e.currentTarget.scrollTop)}
      >
        <table
          aria-label={props.title}
          aria-rowcount={rows().length + 1}
          class="w-full table-fixed text-end tabular-nums"
        >
          <thead class="sticky top-0 bg-[var(--salp-surface)] text-[11px] text-[var(--salp-text-muted)]">
            <tr class="h-7">
              <th class="w-1/2 truncate text-start font-medium">{props.keyLabel ?? 'Name'}</th>
              <For each={props.valueLabels ?? ['Value']}>
                {label => <th class="truncate text-end font-medium">{label}</th>}
              </For>
            </tr>
          </thead>
          <tbody>
            <tr aria-hidden="true" style={{ height: range().start * rowHeight + 'px' }} />
            <For each={rows().slice(range().start, range().end)} keyed={false}>
              {(row, i) => (
                <tr
                  aria-rowindex={range().start + i + 2}
                  style={{ height: rowHeight + 'px' }}
                  class="border-t border-[var(--salp-border-muted)] hover:bg-[var(--salp-surface-muted)]"
                >
                  <td class="truncate text-start">{row().label}</td>
                  <For each={row().values} keyed={false}>
                    {v => <td class="truncate ps-2 text-end font-mono">{formatMetric(v())}</td>}
                  </For>
                </tr>
              )}
            </For>
            <tr
              aria-hidden="true"
              style={{ height: (rows().length - range().end) * rowHeight + 'px' }}
            />
          </tbody>
        </table>
        <Show when={!rows().length}>
          <div class="py-2 text-center text-[var(--salp-text-muted)]">
            {query() ? 'No matching rows' : (props.empty ?? 'No data')}
          </div>
        </Show>
      </div>
    </>
  )
}

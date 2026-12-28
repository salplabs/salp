import { createEffect, createMemo, createSignal, Show } from 'solid-js'
import { TreeActionButton, TreeRow, TooltipArea } from '@salpland/ui'
import { valueTone } from '../../app/workbench/debugger/debuggerView'
import { useOutput } from './OutputContext'
import { OutputTree } from './OutputTree'

type VariableRow = {
  key: string
  name: string
  depth: number
  reference?: number
  value?: string
  type?: string
  scope?: boolean
  removable?: string
  error?: boolean
  expanded: boolean
  loading: boolean
  /** Its children are shown but not there yet, or couldn't be read. */
  wanted?: boolean
}
export function DebuggerVariables(props: { mode: 'scopes' | 'watches' }) {
  const { state, current } = useOutput()
  const [expanded, setExpanded] = createSignal<ReadonlyMap<string, boolean>>(new Map())
  const rows = createMemo(() => {
    const debug = state().debugger
    const result: VariableRow[] = []
    const add = (
      entry: Omit<VariableRow, 'expanded' | 'loading' | 'wanted'>,
      defaultOpen = false,
      ancestors = new Set<number>()
    ) => {
      const open = !!entry.reference && (expanded().get(entry.key) ?? defaultOpen)
      const items = entry.reference ? debug.children[entry.reference] : undefined
      const failed = entry.reference ? debug.childErrors[entry.reference] : undefined
      result.push({
        ...entry,
        expanded: open,
        wanted: open && !items,
        loading: open && !items && failed === undefined
      })
      if (open && !items && failed !== undefined)
        result.push({
          key: `${entry.key}/failed`,
          name: `Could not load: ${failed}`,
          depth: entry.depth + 1,
          error: true,
          expanded: false,
          loading: false
        })
      if (!open || !items || entry.depth >= 64 || ancestors.has(entry.reference!)) return
      const seen = new Set(ancestors).add(entry.reference!)
      items.forEach((child, index) =>
        add(
          {
            key: `${entry.key}/${child.name}:${index}`,
            name: child.name,
            value: child.value,
            type: child.type,
            reference: child.variablesReference,
            depth: entry.depth + 1
          },
          false,
          seen
        )
      )
      if (!items.length)
        result.push({
          key: `${entry.key}/empty`,
          name: 'No properties',
          depth: entry.depth + 1,
          expanded: false,
          loading: false
        })
    }
    if (props.mode === 'scopes')
      debug.scopes.forEach((scope, index) =>
        add(
          {
            key: `scope:${scope.name}`,
            name: scope.name,
            reference: scope.reference,
            scope: true,
            depth: 0
          },
          index === 0
        )
      )
    else
      debug.watches.forEach(expression => {
        const value = debug.status === 'paused' ? debug.watchResults[expression] : undefined
        add({
          key: `watch:${expression}`,
          name: expression,
          value: debug.status === 'paused' ? (value?.value ?? '…') : 'not available',
          type: value?.type,
          reference: value?.reference,
          error: value?.error,
          removable: expression,
          depth: 0
        })
      })
    return result
  })
  let inspection = -1
  const requested = new Set<number>()
  createEffect(
    () => ({
      inspection: state().debugger.inspection,
      ticket: state().revision,
      paused: state().debugger.status === 'paused',
      requests: rows()
        .filter(row => row.wanted)
        .map(row => row.reference!)
    }),
    value => {
      if (value.inspection !== inspection) {
        inspection = value.inspection
        requested.clear()
      }
      if (!value.paused) return
      for (const reference of value.requests)
        if (!requested.has(reference)) {
          requested.add(reference)
          current()?.debugger.loadChildren(value.ticket, value.inspection, reference)
        }
    }
  )
  const toggle = (row: VariableRow, next = !row.expanded) => {
    if (!row.reference) return
    // Opening it again asks once more for what couldn't be read.
    if (!next) requested.delete(row.reference)
    setExpanded(previous => new Map(previous).set(row.key, next))
  }
  return (
    <Show
      when={rows().length}
      fallback={
        <p class="px-3 py-1 text-xs text-[var(--salp-text-dimmed)]">
          {props.mode === 'watches'
            ? 'Add an expression to inspect it while paused.'
            : state().debugger.status === 'paused'
              ? 'No variables in this frame'
              : 'Variables appear while paused.'}
        </p>
      }
    >
      <OutputTree
        items={rows()}
        itemKey={row => row.key}
        label={props.mode === 'scopes' ? 'Variables' : 'Watch expressions'}
        revision={state().revision}
        rowLevel={row => row.depth + 1}
        rowExpanded={row => (row.reference ? row.expanded : undefined)}
        onOpen={(row, options) => {
          if (!options.repeat) toggle(row)
        }}
        onExpand={row => toggle(row, true)}
        onCollapse={row => toggle(row, false)}
        renderRow={context => (
          <TooltipArea as="div" content={context.item.name} class="h-full w-full">
            <TreeRow
              label={context.item.name}
              depth={context.item.depth}
              directory={!!context.item.reference}
              expanded={context.item.expanded}
              loading={context.item.loading}
              selected={context.selected}
              focused={context.focused}
              labelClass="font-mono text-xs"
              actions={
                <Show when={context.item.removable}>
                  {expression => (
                    <TreeActionButton
                      icon="x"
                      label={`Remove watch expression ${expression()}`}
                      onClick={() =>
                        current()?.debugger.removeWatch(state().revision, expression())
                      }
                    />
                  )}
                </Show>
              }
            >
              <span class="truncate">
                {context.item.name}
                <Show when={context.item.value !== undefined}>
                  {': '}
                  <span
                    class={
                      context.item.error
                        ? 'text-[var(--salp-danger)]'
                        : valueTone(context.item.value ?? '', context.item.type)
                    }
                  >
                    {context.item.value}
                  </span>
                </Show>
              </span>
            </TreeRow>
          </TooltipArea>
        )}
      />
    </Show>
  )
}

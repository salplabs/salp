import { createEffect, createMemo, createSignal, Show } from 'solid-js'
import { TreeActionButton, TreeRow, TooltipArea, classes } from '@salpland/ui'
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
  removable?: string
  error?: boolean
  expanded: boolean
  loading: boolean
  /** Its children are shown but not there yet, or couldn't be read. */
  wanted?: boolean
}
/** What someone watches first, then the scopes of the selected frame. */
export function DebuggerVariables() {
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
    for (const expression of debug.watches) {
      const value = debug.watchResults[expression]
      add({
        key: `watch:${expression}`,
        name: expression,
        value: value?.value ?? '…',
        type: value?.type,
        reference: value?.reference,
        error: value?.error,
        removable: expression,
        depth: 0
      })
    }
    debug.scopes.forEach((scope, index) =>
      add(
        {
          key: `scope:${scope.name}`,
          name: scope.name,
          reference: scope.reference,
          depth: 0
        },
        index === 0
      )
    )
    return result
  })
  /**
   * After a step, the last rows stay until all that take their place are read,
   * also those someone expanded, so the list holds still.
   */
  const shown = createMemo<{ rows: VariableRow[]; held: boolean }>(last => {
    const next = rows()
    const held =
      !!last?.rows.length &&
      (state().debugger.inspecting || (last.held && next.some(row => row.loading)))
    return { rows: held ? last.rows : next, held }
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
      when={shown().rows.length}
      fallback={
        <p class="px-3 py-1 text-xs text-[var(--salp-text-dimmed)]">
          {state().debugger.inspecting ? 'Reading variables…' : 'No variables in this frame'}
        </p>
      }
    >
      <div
        aria-busy={shown().held ? 'true' : undefined}
        class={classes(
          'flex min-h-0 flex-1 flex-col transition-opacity',
          // Most steps are too quick to show it.
          shown().held && 'opacity-60 delay-200'
        )}
      >
        <OutputTree
          items={shown().rows}
          itemKey={row => row.key}
          label="Variables"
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
                icon={context.item.removable ? 'eye' : undefined}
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
      </div>
    </Show>
  )
}

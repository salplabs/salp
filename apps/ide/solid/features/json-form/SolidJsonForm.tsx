import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { TreeOutline, type TreeOutlineNode, classes } from '@salpland/ui'
import {
  emptyFormSchema,
  FormRowBuilder,
  type FormEdit,
  type FormRow as Row
} from '@salpland/editor-json-form'
import { valueAtPointer } from '@salpland/json-source'
import type { JsonFormCommand } from '../../../app/features/json-form/jsonFormContracts'
import { FormContext, type FormContextValue } from './FormContext'
import { FormRow } from './FormRow'
import { FormAddProperty } from './FormAddProperty'
import { useFormViewport } from './useFormViewport'
import type { JsonFormHandle, SolidJsonFormProps } from './types'

export type { SolidJsonFormProps, JsonFormHandle } from './types'
function MeasuredRow(props: {
  row: Row
  measure(id: string, height: number): void
  children: JSX.Element
  style?: JSX.CSSProperties
}) {
  let root: HTMLDivElement | undefined
  onSettled(() => {
    if (!root) return
    const sync = () =>
      untrack(() => props.measure(props.row.id, root!.getBoundingClientRect().height))
    sync()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(sync)
    observer?.observe(root)
    return () => observer?.disconnect()
  })
  return (
    <div
      ref={element => {
        root = element
      }}
      style={props.style}
    >
      {props.children}
    </div>
  )
}
const NAVIGATION_KEYS = new Set(['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])

/** One schema/value form, reused by Visual JSON and native feature inspectors. */
export function SolidJsonForm(props: SolidJsonFormProps) {
  const [localExpansion, setLocalExpansion] = createSignal({
    expanded: [] as string[],
    collapsed: [] as string[]
  })
  const [localSelection, setLocalSelection] = createSignal<string | null>(null)
  const [drag, setDrag] = createSignal<FormContextValue['drag']>(null)
  const [drop, setDrop] = createSignal<FormContextValue['drop']>(null)
  let viewport: HTMLDivElement | undefined
  const expansion = () => props.expansion ?? localExpansion()
  const selected = () =>
    props.selectedPointer === undefined ? localSelection() : props.selectedPointer
  const select = (pointer: string | null) => {
    setLocalSelection(pointer)
    props.onSelectedPointerChange?.(pointer)
  }
  const readOnly = createMemo(() => !!(props.readOnly || props.readonly))
  const setExpanded = (pointer: string, open: boolean) => {
    const expanded = new Set(expansion().expanded),
      collapsed = new Set(expansion().collapsed)
    if (open) {
      expanded.add(pointer)
      collapsed.delete(pointer)
    } else {
      expanded.delete(pointer)
      collapsed.add(pointer)
    }
    const next = { expanded: [...expanded], collapsed: [...collapsed] }
    setLocalExpansion(next)
    props.onExpansionChange?.(next)
  }
  const valueAt = (pointer: string) => {
    return valueAtPointer(props.value, pointer.slice((props.rootPointer ?? '').length))
  }
  const open = (pointer: string) => {
    if (props.drillIn) props.onNavigate?.(pointer)
    else setExpanded(pointer, !rows().find(row => row.pointer === pointer)?.expanded)
  }
  const edit = (change: FormEdit) => {
    if (readOnly()) return
    props.onEdit?.(change)
    if (
      change.kind === 'set' &&
      change.value &&
      typeof change.value === 'object' &&
      !(valueAt(change.pointer) && typeof valueAt(change.pointer) === 'object')
    ) {
      if (props.drillIn) props.onNavigate?.(change.pointer)
      else setExpanded(change.pointer, true)
    } else if (
      change.kind === 'append' &&
      change.value &&
      typeof change.value === 'object' &&
      !props.drillIn
    )
      setExpanded(
        `${change.pointer}/${Array.isArray(valueAt(change.pointer)) ? (valueAt(change.pointer) as unknown[]).length : 0}`,
        true
      )
  }
  const builder = new FormRowBuilder()
  const allRows = createMemo(() => {
    void props.version
    return builder.build({
      schema: props.schema ?? emptyFormSchema(),
      value: props.value,
      rootPointer: props.rootPointer,
      rootLabel: props.rootLabel,
      readonly: readOnly(),
      diagnostics: props.diagnostics,
      filter: props.filter,
      optionalProperties: props.optionalProperties,
      resolveSchema: props.resolveSchema,
      isLoading: props.isLoading,
      // Everything the callbacks below read; unchanged rows are reused while it holds.
      revision:
        props.version !== undefined || (!props.resolveSchema && !props.isLoading)
          ? [props.version, expansion(), props.drillIn, props.defaultExpandDepth]
          : undefined,
      isExpanded: (pointer, depth, present) =>
        !props.drillIn &&
        (expansion().expanded.includes(pointer) ||
          (!expansion().collapsed.includes(pointer) &&
            present &&
            depth < (props.defaultExpandDepth ?? 2)))
    })
  })
  const floating = createMemo(() =>
    props.floatingAdd && !readOnly()
      ? allRows().find(
          row => row.kind === 'add-property' && row.pointer === (props.rootPointer ?? '')
        )
      : undefined
  )
  const rows = createMemo(() =>
    floating() ? allRows().filter(row => row !== floating()) : allRows()
  )
  const [leadingHeight, setLeadingHeight] = createSignal(0, { ownedWrite: true })
  const list = useFormViewport(
    rows,
    () => !!props.virtual,
    () => viewport,
    leadingHeight
  )
  let leading: HTMLDivElement | undefined
  onSettled(() => {
    if (!leading) return
    const element = leading
    const sync = () => setLeadingHeight(element.offsetHeight)
    sync()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(sync)
    observer?.observe(element)
    return () => observer?.disconnect()
  })
  // Report mounted rows only: a virtual form must not ask for schemas of every
  // expanded object in a large document on each edit.
  createEffect(
    () => list.visible().map(entry => entry.row),
    next => untrack(() => props.onRows?.(next))
  )
  const fields = () => rows().filter(row => row.kind === 'field')
  const canRunRowCommand = (command: JsonFormCommand) => {
    const row = fields().find(row => row.pointer === selected())
    if (['nextRow', 'previousRow', 'firstRow', 'lastRow'].includes(command))
      return fields().length > 0
    if (command === 'collapse') return !!props.drillIn || !!row
    if (command === 'expand' || command === 'edit') return !!row
    if (command === 'moveUp' || command === 'moveDown')
      return !readOnly() && !!row && row.order >= 0
    if (command === 'duplicate') return !readOnly() && !!row && row.index >= 0
    return !readOnly() && !!row?.removable
  }
  let tree: HTMLDivElement | undefined
  // A row a command moves to takes focus once it's mounted, when the tree has focus.
  let pendingFocus: string | null = null
  const rowElement = (pointer: string) =>
    tree?.querySelector<HTMLElement>(`[role="treeitem"][data-pointer="${CSS.escape(pointer)}"]`)
  const focusRow = (pointer: string) => {
    if (!tree?.contains(document.activeElement)) return
    const element = rowElement(pointer)
    if (element) element.focus({ preventScroll: true })
    else pendingFocus = pointer
  }
  createEffect(list.visible, () => {
    if (pendingFocus === null) return
    const element = rowElement(pendingFocus)
    if (!element) return
    pendingFocus = null
    element.focus({ preventScroll: true })
  })
  const selectRow = (row: Row | undefined) => {
    if (row) {
      select(row.pointer)
      list.reveal(row.pointer)
      focusRow(row.pointer)
    }
  }
  const runRowCommand = (command: JsonFormCommand) =>
    untrack(() => {
      if (!canRunRowCommand(command)) return
      const entries = fields(),
        index = entries.findIndex(row => row.pointer === selected()),
        row = entries[index]
      if (command === 'nextRow') selectRow(entries[Math.min(entries.length - 1, index + 1)])
      else if (command === 'previousRow') selectRow(entries[Math.max(0, index - 1)])
      else if (command === 'firstRow') selectRow(entries[0])
      else if (command === 'lastRow') selectRow(entries.at(-1))
      else if (command === 'collapse') {
        if (props.drillIn) props.onNavigate?.(null)
        else if (row?.expanded) setExpanded(row.pointer, false)
        else selectRow(entries.find(entry => entry.pointer === row?.parentPointer))
      } else if (command === 'expand') {
        if (row?.expandable && !row.expanded) open(row.pointer)
        else if (row?.expanded) selectRow(entries[index + 1])
      } else if (command === 'edit') {
        if (row?.expandable) open(row.pointer)
        else
          viewport
            ?.querySelector<HTMLElement>(
              `[data-pointer="${CSS.escape(row!.pointer)}"] [data-row-control] input, [data-pointer="${CSS.escape(row!.pointer)}"] [data-row-control] button, [data-pointer="${CSS.escape(row!.pointer)}"] [data-row-control] textarea, [data-pointer="${CSS.escape(row!.pointer)}"] [data-row-control] [tabindex="0"]`
            )
            ?.focus({ preventScroll: true })
      } else if (row && (command === 'moveUp' || command === 'moveDown'))
        edit({ kind: 'move', pointer: row.pointer, delta: command === 'moveDown' ? 1 : -1 })
      else if (row && command === 'duplicate')
        edit({ kind: 'append', pointer: row.parentPointer, value: valueAt(row.pointer) })
      else if (row) {
        edit({ kind: 'remove', pointer: row.pointer })
        selectRow(entries[index + 1] ?? entries[index - 1])
      }
    })
  const handle: JsonFormHandle = {
    reveal: pointer => untrack(() => list.reveal(pointer)),
    canRunRowCommand: command => untrack(() => canRunRowCommand(command)),
    runRowCommand
  }
  onSettled(() => {
    props.ref?.(handle)
    return () => props.ref?.(null)
  })
  const context: FormContextValue = {
    props,
    readOnly,
    selected,
    select,
    valueAt,
    edit,
    open,
    get drag() {
      return drag()
    },
    set drag(value) {
      setDrag(value)
    },
    get drop() {
      return drop()
    },
    set drop(value) {
      setDrop(value)
    }
  }
  // ui-sdk's tree moves between rows with arrows, Home, End and typeahead; the form's own keys
  // run its row commands first. A host matcher replaces both.
  // Focus entering a row selects it, so commands act on the focused row.
  const onRowKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return
    let command: JsonFormCommand | undefined
    if (props.commandForKey) {
      command = props.commandForKey(event)
      if (!command && NAVIGATION_KEYS.has(event.key)) {
        event.preventDefault()
        return
      }
    } else if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown'))
      command = event.key === 'ArrowUp' ? 'moveUp' : 'moveDown'
    else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'd')
      command = 'duplicate'
    else if (props.drillIn && event.key === 'ArrowLeft') command = 'collapse'
    else
      command = (
        { Enter: 'edit', Delete: 'delete', Backspace: 'deleteBackward' } as Record<
          string,
          JsonFormCommand
        >
      )[event.key]
    if (command && canRunRowCommand(command)) {
      event.preventDefault()
      runRowCommand(command)
    }
  }
  // The whole field hierarchy, mounted or not, so keys reach rows a virtual form hasn't rendered.
  const outline = createMemo(() => {
    const roots: TreeOutlineNode[] = []
    const nodes = new Map<string, TreeOutlineNode>()
    for (const row of fields()) {
      const node: TreeOutlineNode = {
        value: row.pointer,
        label: row.label,
        children: row.expandable ? [] : undefined
      }
      nodes.set(row.pointer, node)
      const parent = nodes.get(row.parentPointer)
      if (parent) (parent.children ??= []).push(node)
      else roots.push(node)
    }
    return roots
  })
  const expandedPointers = createMemo(() =>
    fields()
      .filter(row => row.expandable && row.expanded)
      .map(row => row.pointer)
  )
  return (
    <FormContext value={context}>
      <div
        class={classes('relative flex min-h-0 flex-col', { 'h-full': props.virtual }, props.class)}
      >
        <div
          ref={element => {
            viewport = element
          }}
          class={classes('@container', {
            'h-full min-h-0 overflow-auto': props.virtual,
            'pb-20': !!floating()
          })}
          data-json-form-viewport
          onScroll={event => list.onScroll(event.currentTarget)}
        >
          <div
            ref={element => {
              leading = element
            }}
          >
            {props.leading}
          </div>
          <TreeOutline
            ref={(element: HTMLDivElement) => {
              tree = element
            }}
            class="outline-none"
            ariaLabel="Visual JSON editor"
            items={outline()}
            expanded={expandedPointers()}
            onExpandedChange={(pointer, expand) => {
              if (props.drillIn) {
                if (expand) props.onNavigate?.(pointer)
              } else setExpanded(pointer, expand)
            }}
            value={selected()}
            onValueChange={select}
            onHighlight={pointer => list.reveal(pointer)}
            onRowKeyDown={onRowKeyDown}
          >
            <div
              class={props.virtual ? 'relative w-full' : undefined}
              style={props.virtual ? { height: `${list.geometry().total}px` } : undefined}
            >
              <For each={list.visible()} keyed={entry => entry.row.id}>
                {entry => (
                  <MeasuredRow
                    row={entry().row}
                    measure={list.measure}
                    style={
                      props.virtual
                        ? {
                            position: 'absolute',
                            top: `${entry().offset}px`,
                            left: '0',
                            right: '0'
                          }
                        : undefined
                    }
                  >
                    <FormRow row={entry().row} />
                  </MeasuredRow>
                )}
              </For>
            </div>
            <Show when={!rows().length}>
              <p class="px-3 py-6 text-center text-xs text-[var(--salp-text-muted)]">
                {props.filter
                  ? 'Nothing matches your search.'
                  : floating()
                    ? 'Nothing here yet. Add a property with the + button.'
                    : 'There is nothing to configure here.'}
              </p>
            </Show>
          </TreeOutline>
        </div>
        <Show when={floating()}>
          {row => (
            <div class="absolute end-4 bottom-4 z-10">
              <FormAddProperty row={row()} floating />
            </div>
          )}
        </Show>
      </div>
    </FormContext>
  )
}

import { createMemo, createSignal, Match, Show, Switch } from 'solid-js'
import {
  announce,
  Badge,
  Button,
  Divider,
  Icon,
  Input,
  Menu,
  Popover,
  Select,
  Spinner,
  startDragCopy,
  type MenuItem,
  TooltipArea,
  TreeOutlineItem,
  ToolbarButton,
  writeClipboardText
} from '@salpland/ui'
import {
  starterValue,
  validateDynamicKey,
  type FormJsonType,
  type FormRow as Row
} from '@salpland/editor-json-form'
import { FormAddProperty } from './FormAddProperty'
import { FormValue } from './FormValue'
import { FormIssues } from './FormIssues'
import { useFormContext } from './FormContext'

export function FormRow(props: { row: Row }) {
  const ctx = useFormContext()
  const [renaming, setRenaming] = createSignal(false)
  const [rename, setRename] = createSignal('')
  const [renameError, setRenameError] = createSignal<string | null>(null)
  const [helpOpen, setHelpOpen] = createSignal(false)
  const readOnly = () => ctx.readOnly() || props.row.schema.readOnly
  const label = () =>
    ctx.props.showKeys && props.row.index < 0 && props.row.key ? props.row.key : props.row.label
  const container = () => props.row.widget === 'object' || props.row.widget === 'array'
  const typeKeys = createMemo(() => props.row.types.join('|'))
  const typeOptions = createMemo(() =>
    typeKeys()
      .split('|')
      .filter(Boolean)
      .map(type => ({ value: type, label: type }))
  )
  const selected = () => ctx.selected() === props.row.pointer
  const open = () => ctx.open(props.row.pointer)
  const beginRename = () => {
    if (readOnly()) return
    setRename(props.row.key)
    setRenameError(null)
    setRenaming(true)
  }
  const commitRename = () => {
    if (!renaming() || readOnly()) return
    const key = rename().trim()
    if (key === props.row.key) {
      setRenaming(false)
      return
    }
    const error = validateDynamicKey(
      key,
      props.row.nameRules,
      Object.keys(ctx.valueAt(props.row.parentPointer) ?? {})
    )
    setRenameError(error)
    if (!error) {
      setRenaming(false)
      ctx.edit({ kind: 'rename', pointer: props.row.pointer, key })
    }
  }
  const actions = createMemo<MenuItem[][]>(() => {
    const row = props.row
    if (readOnly() || row.kind !== 'field' || !row.present) return []
    const entries: MenuItem[] = []
    if (row.order >= 0 && row.orderCount > 1)
      entries.push(
        {
          id: 'up',
          label: 'Move up',
          iconName: 'arrow-up',
          disabled: row.order === 0,
          onSelect: () => ctx.edit({ kind: 'move', pointer: props.row.pointer, delta: -1 })
        },
        {
          id: 'down',
          label: 'Move down',
          iconName: 'arrow-down',
          disabled: row.order >= row.orderCount - 1,
          onSelect: () => ctx.edit({ kind: 'move', pointer: props.row.pointer, delta: 1 })
        }
      )
    if (row.index >= 0)
      entries.push({
        id: 'duplicate',
        label: 'Duplicate',
        iconName: 'copy-plus',
        onSelect: () =>
          ctx.edit({
            kind: 'append',
            pointer: props.row.parentPointer,
            value: ctx.valueAt(props.row.pointer)
          })
      })
    if (row.renamable)
      entries.push({ id: 'rename', label: 'Rename', iconName: 'pencil', onSelect: beginRename })
    if (row.resettable)
      entries.push({
        id: 'reset',
        label: 'Reset to default',
        iconName: 'rotate-ccw',
        onSelect: () => ctx.edit({ kind: 'remove', pointer: props.row.pointer })
      })
    if (container() && !ctx.props.drillIn && ctx.props.onNavigate)
      entries.unshift({
        id: 'focus',
        label: 'Open as page',
        iconName: 'square-arrow-out-up-right',
        onSelect: () => ctx.props.onNavigate?.(props.row.pointer)
      })
    entries.push({
      id: 'copy',
      label: 'Copy as JSON',
      iconName: 'clipboard-copy',
      onSelect: () => {
        void writeClipboardText(JSON.stringify(ctx.valueAt(props.row.pointer), null, 2)).then(
          () => announce('Copied as JSON'),
          () => announce('Could not copy')
        )
      }
    })
    return row.removable && !row.resettable
      ? [
          entries,
          [
            {
              id: 'remove',
              label: 'Remove',
              iconName: 'trash-2',
              danger: true,
              onSelect: () => ctx.edit({ kind: 'remove', pointer: props.row.pointer })
            }
          ]
        ]
      : [entries]
  })
  const clearDrag = () => {
    ctx.drag = null
    ctx.drop = null
  }
  // The row under the pointer takes the drop when it's an orderable sibling of the dragged one.
  const dropAt = (source: HTMLElement, x: number, y: number) => {
    const target = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-pointer]')
    const drag = ctx.drag
    if (
      !drag ||
      !target ||
      target.closest('[role="tree"]') !== source.closest('[role="tree"]') ||
      target.dataset.pointer === drag.pointer ||
      target.dataset.parentPointer !== drag.parent ||
      target.dataset.orderable === undefined
    )
      return (ctx.drop = null)
    const bounds = target.getBoundingClientRect()
    return (ctx.drop = {
      pointer: target.dataset.pointer!,
      placement: y < bounds.top + bounds.height / 2 ? 'before' : 'after'
    })
  }
  const startDrag = (event: PointerEvent) => {
    const source = (event.currentTarget as HTMLElement).closest<HTMLElement>('[data-pointer]')
    if (event.button !== 0 || readOnly() || !source) return
    event.preventDefault()
    ctx.drag = { pointer: props.row.pointer, parent: props.row.parentPointer }
    startDragCopy(event, {
      source,
      onMove: ({ x, y }) => !!dropAt(source, x, y),
      onDrop: () => {
        const { drag, drop } = ctx
        clearDrag()
        if (drag && drop)
          ctx.edit({
            kind: 'reorder',
            pointer: drag.pointer,
            target: drop.pointer,
            placement: drop.placement
          })
      },
      onCancel: clearDrag
    })
  }
  return (
    <Switch>
      <Match when={props.row.kind === 'field'}>
        <TreeOutlineItem
          class={[
            'salp-hover-scope group/json-row relative rounded-sm hover:bg-[var(--salp-state-hover)]',
            {
              'bg-[var(--salp-state-selected)]': selected(),
              'cursor-pointer': props.row.expandable && !renaming(),
              'mt-2 first:mt-0': container() && props.row.depth === 0
            }
          ]}
          value={props.row.pointer}
          label={props.row.label}
          data-pointer={props.row.pointer}
          data-parent-pointer={props.row.parentPointer}
          data-orderable={props.row.order >= 0 && !readOnly() ? '' : undefined}
          onFocusIn={() => ctx.select(props.row.pointer)}
          onClick={event => {
            const target = event.target as Element
            if (
              target.closest('button,input,textarea,[role="combobox"]') ||
              (!props.row.expandable && target.closest('[data-row-control]'))
            )
              return
            ctx.select(props.row.pointer)
            if (props.row.expandable) open()
          }}
        >
          <Show when={ctx.drop?.pointer === props.row.pointer}>
            <span
              aria-hidden="true"
              class={[
                'pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-[var(--salp-accent)]',
                ctx.drop?.placement === 'before' ? 'top-0' : 'bottom-0'
              ]}
            />
          </Show>
          <Show when={props.row.depth > 0}>
            <span
              aria-hidden="true"
              class="pointer-events-none absolute inset-y-0 start-[23px] bg-[repeating-linear-gradient(to_right,var(--salp-divider-color)_0_1px,transparent_1px_14px)]"
              style={{ width: `${props.row.depth * 14}px` }}
            />
          </Show>
          <div
            class={[
              'grid items-start gap-x-4 gap-y-0.5 py-1 pe-1 @lg:grid-cols-[minmax(9rem,16rem)_minmax(0,1fr)]',
              {
                'min-h-10 py-1.5': ctx.props.drillIn,
                'grid-cols-[minmax(0,auto)_minmax(0,1fr)]': container()
              }
            ]}
            style={{ 'padding-inline-start': `${props.row.depth * 14 + 16}px` }}
          >
            <div class="relative flex min-h-6 min-w-0 items-center gap-1">
              <Show when={!readOnly() && props.row.order >= 0 && props.row.orderCount > 1}>
                <TooltipArea
                  class="absolute -start-4 flex h-5 w-3 cursor-grab touch-none select-none items-center justify-center text-[var(--salp-text-dimmed)] opacity-0 group-hover/json-row:opacity-100 group-focus-within/json-row:opacity-100"
                  content="Drag to reorder"
                  aria-hidden="true"
                  data-drag-handle=""
                  onPointerDown={startDrag}
                >
                  <Icon name="grip-vertical" size={12} />
                </TooltipArea>
              </Show>
              <Show when={!ctx.props.drillIn}>
                <Show when={props.row.expandable} fallback={<span class="w-4 shrink-0" />}>
                  <ToolbarButton
                    size="xs"
                    icon="chevron-right"
                    label={`${props.row.expanded ? 'Collapse' : 'Expand'} ${label()}`}
                    tooltip={props.row.expanded ? 'Collapse' : 'Expand'}
                    class={['size-4! min-h-4!', { 'rotate-90': props.row.expanded }]}
                    onClick={open}
                  />
                </Show>
              </Show>
              <Show
                when={renaming()}
                fallback={
                  <TooltipArea
                    class={[
                      'truncate text-xs',
                      {
                        'font-semibold text-[var(--salp-text-highlighted)]':
                          container() && props.row.present,
                        'text-[var(--salp-text-toned)]': !container() && props.row.present,
                        'font-mono text-2xs': ctx.props.showKeys,
                        'line-through': props.row.schema.deprecated,
                        'text-[var(--salp-text-muted)]':
                          !props.row.present && props.row.value === undefined
                      }
                    ]}
                    content={props.row.key}
                    onDblClick={() => {
                      if (props.row.renamable) beginRename()
                    }}
                  >
                    {label()}
                  </TooltipArea>
                }
              >
                <Input
                  size="xs"
                  ariaLabel="New name"
                  value={rename()}
                  onValueChange={setRename}
                  error={renameError() ?? undefined}
                  inputProps={{
                    autofocus: true,
                    onFocus: event => event.currentTarget.select(),
                    onBlur: commitRename,
                    onKeyDown: event => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        commitRename()
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        setRenaming(false)
                      }
                    }
                  }}
                />
              </Show>
              <Show when={props.row.required}>
                <TooltipArea class="text-3xs text-[var(--salp-accent)]" content="Required">
                  *
                </TooltipArea>
              </Show>
              <Show when={props.row.tag}>
                <Badge label={props.row.tag} size="xs" />
              </Show>
              <Show when={props.row.description}>
                <Popover
                  open={helpOpen()}
                  ariaLabel={`Help for ${label()}`}
                  onOpenChange={setHelpOpen}
                  renderTrigger={attributes => (
                    <ToolbarButton
                      {...attributes}
                      size="xs"
                      icon="circle-help"
                      label={`Help for ${label()}`}
                      tooltip="Help"
                    />
                  )}
                >
                  <div class="max-w-80 space-y-1.5 p-3 text-xs">
                    <p>{label()}</p>
                    <p class="whitespace-pre-wrap leading-5">{props.row.description}</p>
                    <code class="text-3xs text-[var(--salp-text-muted)]">{props.row.key}</code>
                  </div>
                </Popover>
              </Show>
              <Show when={props.row.schema.readOnly}>
                <Icon name="lock" size={12} label="Read-only" />
              </Show>
              <Show when={props.row.nestedIssues}>
                <Badge tone="danger" size="xs" label={props.row.nestedIssues} />
              </Show>
            </div>
            <div class="flex min-w-0 flex-col gap-1">
              <div class="flex min-h-6 min-w-0 items-center gap-1">
                <div class="min-w-0 flex-1" data-row-control>
                  <Show
                    when={props.row.present || props.row.value !== undefined}
                    fallback={
                      <Button
                        size="xs"
                        icon="plus"
                        variant="ghost"
                        label={`Add ${label()}`}
                        disabled={readOnly()}
                        onClick={() =>
                          ctx.edit({
                            kind: 'set',
                            pointer: props.row.pointer,
                            value: starterValue(props.row.schema)
                          })
                        }
                      />
                    }
                  >
                    <Show when={container()} fallback={<FormValue row={props.row} />}>
                      <div class="flex min-h-6 items-center gap-2 text-2xs text-[var(--salp-text-muted)]">
                        <span class="truncate">
                          {ctx.props.showKeys && props.row.preview
                            ? props.row.preview
                            : props.row.readablePreview || props.row.summary}
                        </span>
                        <Show when={props.row.loading}>
                          <Spinner size="xs" />
                        </Show>
                        <Show when={ctx.props.drillIn}>
                          <Icon name="chevron-right" size={14} class="ms-auto" />
                        </Show>
                      </div>
                    </Show>
                  </Show>
                </div>
                <div
                  class="salp-hover-actions flex shrink-0 gap-px"
                  data-visible={selected() ? '' : undefined}
                >
                  <Show when={props.row.present && props.row.types.length > 1}>
                    <Select
                      size="xs"
                      ariaLabel={`Value type for ${label()}`}
                      value={props.row.type}
                      options={typeOptions()}
                      disabled={readOnly()}
                      onValueChange={type => {
                        if (type && type !== props.row.type && !readOnly())
                          ctx.edit({
                            kind: 'set',
                            pointer: props.row.pointer,
                            value: starterValue(props.row.schema, type as FormJsonType)
                          })
                      }}
                    />
                  </Show>
                  <Show when={actions().length}>
                    <Menu
                      groups={actions()}
                      ariaLabel={`Actions for ${label()}`}
                      renderTrigger={attributes => (
                        <ToolbarButton
                          {...attributes}
                          size="xs"
                          icon="ellipsis"
                          label={`Actions for ${label()}`}
                          tooltip="Actions"
                        />
                      )}
                    />
                  </Show>
                </div>
              </div>
              <Show when={selected() && !container() && props.row.description}>
                <p class="line-clamp-2 max-w-prose text-2xs leading-4 text-[var(--salp-text-muted)]">
                  {props.row.description}
                </p>
              </Show>
              <Show when={props.row.issues.length}>
                <FormIssues
                  issues={props.row.issues}
                  readOnly={readOnly()}
                  onFix={fix => ctx.edit(fix.edit)}
                />
              </Show>
            </div>
          </div>
        </TreeOutlineItem>
      </Match>
      <Match when={props.row.kind === 'section'}>
        <Divider label={props.row.label} class="px-3 pt-3" spacing="sm" />
      </Match>
      <Match when={props.row.kind === 'add-property'}>
        <div class="py-0.5" style={{ 'padding-inline-start': `${props.row.depth * 14 + 32}px` }}>
          <FormAddProperty row={props.row} />
        </div>
      </Match>
      <Match when={props.row.kind === 'add-item'}>
        <div class="py-0.5" style={{ 'padding-inline-start': `${props.row.depth * 14 + 32}px` }}>
          <Button
            size="xs"
            icon="plus"
            variant="link"
            class="text-2xs"
            disabled={readOnly()}
            onClick={() =>
              ctx.edit({ kind: 'append', pointer: props.row.pointer, value: props.row.value })
            }
          >
            {props.row.label}
          </Button>
        </div>
      </Match>
      <Match when={true}>
        <p class="px-3 py-2 text-xs text-[var(--salp-text-muted)]">
          {props.row.note || props.row.label}
        </p>
      </Match>
    </Switch>
  )
}

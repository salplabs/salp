import { createMemo, createSignal, createUniqueId, Show } from 'solid-js'
import {
  Icon,
  Kbd,
  SectionHeader,
  SectionMenu,
  Tree,
  TreeActionButton,
  TreeRow,
  type SidebarAction,
  type TreeHandle
} from '@salplabs/ui'
import { EXAMPLE_TREE, type ExampleTreeItem } from './tree-data'

/** A domain-free tree composition, shared with the focused gallery interaction tests. */
export function WorkbenchTreeExample() {
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(
    new Set(['behavior', 'entities'])
  )
  const [selection, setSelection] = createSignal<readonly string[]>(['firefly'])
  const [focused, setFocused] = createSignal<string | null>(null)
  const [lastAction, setLastAction] = createSignal(
    'Select a file, expand a folder, or inspect a row.'
  )
  const [filesOpen, setFilesOpen] = createSignal(true)
  const [detailsOpen, setDetailsOpen] = createSignal(false)
  const filesId = `example-files-${createUniqueId()}`
  const detailsId = `example-details-${createUniqueId()}`
  let tree: TreeHandle<ExampleTreeItem> | undefined
  const rows = createMemo(() => {
    const visible: ExampleTreeItem[] = []
    const visit = (items: readonly ExampleTreeItem[]) => {
      for (const item of items) {
        visible.push(item)
        if (item.children && expanded().has(item.id)) visit(item.children)
      }
    }
    visit(EXAMPLE_TREE)
    return visible
  })
  const setOpen = (item: ExampleTreeItem, open: boolean) => {
    if (!item.children || item.disabled) return
    setExpanded(previous => {
      const next = new Set(previous)
      if (open) next.add(item.id)
      else next.delete(item.id)
      return next
    })
  }
  const expand = (item: ExampleTreeItem) => {
    if (!item.children) return
    if (!expanded().has(item.id)) setOpen(item, true)
    else if (item.children[0]) tree?.reveal(item.children[0].id, { focus: true })
  }
  const collapse = (item: ExampleTreeItem) => {
    if (item.children && expanded().has(item.id)) setOpen(item, false)
    else if (item.parent) tree?.reveal(item.parent, { focus: true })
  }
  const selectedLabels = createMemo(() => {
    const selected = new Set(selection())
    return rows()
      .filter(item => selected.has(item.id))
      .map(item => item.label)
  })
  const focusedLabel = createMemo(
    () => rows().find(item => item.id === focused())?.label ?? 'Use the arrow keys'
  )
  const sectionActions: readonly SidebarAction[] = [
    {
      id: 'collapse-folders',
      label: 'Collapse folders',
      icon: 'i-lucide-chevrons-down-up',
      overflow: true,
      group: 'tree',
      run: () => {
        setExpanded(new Set<string>())
        setFocused(null)
        setSelection([])
        setLastAction('Collapsed all example folders.')
      }
    },
    {
      id: 'reset-tree',
      label: 'Reset tree example',
      icon: 'i-lucide-rotate-ccw',
      overflow: true,
      group: 'tree',
      run: () => {
        setExpanded(new Set(['behavior', 'entities']))
        setFocused(null)
        setSelection(['firefly'])
        setLastAction('Restored the example tree.')
      }
    },
    {
      id: 'unavailable',
      label: 'Unavailable action',
      icon: 'i-lucide-lock',
      overflow: true,
      group: 'other',
      disabled: true,
      run: () => {}
    }
  ]
  const appearance = (item: ExampleTreeItem) =>
    item.children
      ? expanded().has(item.id)
        ? 'i-lucide-folder-open'
        : 'i-lucide-folder'
      : item.disabled
        ? 'i-lucide-folder-lock'
        : item.label.endsWith('.png')
          ? 'i-lucide-image'
          : 'i-lucide-file-code'
  return (
    <div class="grid min-w-0 grid-cols-[minmax(0,1.2fr)_minmax(13rem,1fr)] gap-6 max-md:grid-cols-1">
      <div class="flex h-80 min-h-0 flex-col rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface-muted)] py-1">
        <SectionHeader
          title="Files"
          icon="i-lucide-folder-tree"
          expanded={filesOpen()}
          onExpandedChange={setFilesOpen}
          controlsId={filesId}
          count={rows().length}
          actionsAlwaysVisible
          headerActions={<SectionMenu ariaLabel="File section actions" actions={sectionActions} />}
        />
        <div
          id={filesId}
          class="flex min-h-0 flex-1 flex-col"
          hidden={!filesOpen()}
          data-tree-example-files
        >
          <Tree
            ref={api => {
              tree = api
            }}
            items={rows()}
            itemKey={item => item.id}
            label="Example project files"
            rowHeight={28}
            focused={focused()}
            onFocusedChange={setFocused}
            selection={selection()}
            onSelectionChange={setSelection}
            multiselect
            rowLevel={item => item.depth + 1}
            rowExpanded={item => (item.children ? expanded().has(item.id) : undefined)}
            rowDisabled={item => !!item.disabled}
            typeAheadLabel={item => item.label}
            onExpand={expand}
            onCollapse={collapse}
            onOpen={(item, options) => {
              if (item.children) {
                if (!options.repeat) setOpen(item, !expanded().has(item.id))
              } else setLastAction(`Opened ${item.label}${options.side ? ' to the side' : ''}.`)
            }}
            renderRow={context => (
              <TreeRow
                label={context.item.label}
                description={context.item.disabled ? 'Read only' : undefined}
                depth={context.item.depth}
                directory={!!context.item.children}
                expanded={expanded().has(context.item.id)}
                icon={appearance(context.item)}
                disabled={context.item.disabled}
                selected={context.selected}
                focused={context.focused}
                decorations={
                  <>
                    <Show when={context.item.modified}>
                      <span class="text-[var(--salp-accent)]" aria-label="Modified">
                        M
                      </span>
                    </Show>
                    <Show when={context.item.warnings}>
                      <span
                        class="inline-flex items-center gap-1 text-[var(--salp-warning)]"
                        aria-label={`${context.item.warnings} warnings`}
                      >
                        <Icon name="i-lucide-triangle-alert" size={12} />
                        {context.item.warnings}
                      </span>
                    </Show>
                  </>
                }
                actions={
                  <Show when={!context.item.children && !context.item.disabled}>
                    <TreeActionButton
                      icon="i-lucide-info"
                      label={`Inspect ${context.item.label}`}
                      variant="ghost"
                      size="xs"
                      onClick={event => {
                        event.stopPropagation()
                        setLastAction(`Inspected ${context.item.label}.`)
                      }}
                    />
                  </Show>
                }
              />
            )}
          />
        </div>
        <SectionHeader
          title="Preview details"
          icon="i-lucide-info"
          expanded={detailsOpen()}
          onExpandedChange={setDetailsOpen}
          controlsId={detailsId}
        />
        <div
          id={detailsId}
          class="shrink-0 px-3 pb-2 text-xs leading-5 text-[var(--salp-text-muted)]"
          hidden={!detailsOpen()}
          data-tree-example-details
        >
          Selected: {selectedLabels().join(', ') || 'None'}
        </div>
      </div>
      <div class="flex min-w-0 flex-col justify-between gap-5">
        <div class="space-y-3 text-xs leading-5 text-[var(--salp-text-muted)]">
          <p>
            Hover gently lifts a row. Selection adds a soft orange tint. Keyboard focus uses a
            stronger fill without an outline.
          </p>
          <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            <dt>Selected</dt>
            <dd
              class="truncate font-medium text-[var(--salp-text-highlighted)]"
              data-tree-selection
            >
              {selectedLabels().join(', ') || 'None'}
            </dd>
            <dt>Focused</dt>
            <dd class="truncate text-[var(--salp-text-highlighted)]">{focusedLabel()}</dd>
          </dl>
          <p>
            Generated assets are disabled. Collapse a section or use its action menu; badges and
            inspect buttons are ordinary row compositions.
          </p>
        </div>
        <div class="space-y-3">
          <p
            class="min-h-10 rounded-md bg-[var(--salp-surface-elevated)] px-3 py-2 text-xs leading-5 text-[var(--salp-text-muted)]"
            role="status"
            aria-live="polite"
            data-tree-example-status
          >
            {lastAction()}
          </p>
          <div
            class="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-[var(--salp-text-dimmed)]"
            aria-label="Tree keyboard shortcuts"
          >
            <span class="inline-flex items-center gap-1">
              <Kbd size="xs" value="ArrowUp" />
              <Kbd size="xs" value="ArrowDown" />
              Move
            </span>
            <span class="inline-flex items-center gap-1">
              <Kbd size="xs" value="ArrowLeft" />
              <Kbd size="xs" value="ArrowRight" />
              Folders
            </span>
            <span class="inline-flex items-center gap-1">
              <Kbd size="xs" value="Enter" />
              Open
            </span>
            <span class="inline-flex items-center gap-1">
              <Kbd size="xs" value="Shift" />
              Range
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}

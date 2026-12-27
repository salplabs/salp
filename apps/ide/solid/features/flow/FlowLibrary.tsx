import { createMemo, Show } from 'solid-js'
import {
  Empty,
  Icon,
  Input,
  LoadingState,
  SectionHeader,
  Select,
  startDragCopy,
  Tree,
  TreeActionButton,
  TreeRow,
  ToolbarButton
} from '@salpland/ui'
import type { FlowComponentCategory } from '@salpland/editor-flow'
import type { FlowLibraryPlacement } from '../../../app/features/flow/runtime/library'
import type { FlowLibrarySection } from '../../../app/features/flow/flowEditorState'
import type { FlowSnapshot, FlowCommands } from './contracts'

type Row = {
  id: string
  label: string
  icon: string
  category?: FlowComponentCategory
  expanded?: boolean
  depth?: number
  placement?: FlowLibraryPlacement
  nodeId?: string
  favorite?: boolean
}
function LibraryRows(props: {
  rows: Row[]
  state: FlowSnapshot
  commands: FlowCommands
  label: string
}) {
  const open = (row: Row) => {
    if (row.category) props.commands.call('toggleComponentCategory', row.category)
    else if (row.nodeId) {
      const node = props.state.graph.nodes.find(node => node.id === row.nodeId)
      if (node) props.commands.call('focusLibraryNode', node)
    } else if (row.placement && !props.state.readonly)
      props.commands.call('placeLibraryItem', row.placement)
  }
  return (
    <div class="h-48 min-h-20 max-h-64">
      <Tree
        items={props.rows}
        itemKey={row => row.id}
        label={props.label}
        rowHeight={28}
        rowLevel={row => (row.depth ?? 0) + 1}
        rowExpanded={row => (row.category ? row.expanded : undefined)}
        rowDisabled={row => props.state.readonly && !!row.placement}
        onOpen={(row, options) => {
          // A tree double click already activated this placement on its first click.
          if (!options.repeat || !row.placement) open(row)
        }}
        onExpand={row => {
          if (row.category && !row.expanded) open(row)
        }}
        onCollapse={row => {
          if (row.category && row.expanded) open(row)
        }}
        renderRow={context => (
          <div
            data-library-placement={context.item.placement ? '' : undefined}
            onPointerDown={event => {
              const placement = context.item.placement
              if (!placement || props.state.readonly || event.button !== 0) return
              if ((event.target as Element).closest('button')) return
              props.commands.call('startLibraryDrag', placement)
              startDragCopy(event, {
                source: event.currentTarget,
                onMove: point =>
                  !!props.commands.call('libraryDragOver', { clientX: point.x, clientY: point.y }),
                onDrop: point =>
                  props.commands.call('dropLibraryItem', { clientX: point.x, clientY: point.y }),
                onCancel: () => props.commands.call('endLibraryDrag')
              })
            }}
          >
            <TreeRow
              label={context.item.label}
              icon={context.item.icon}
              depth={context.item.depth ?? 0}
              directory={!!context.item.category}
              expanded={context.item.expanded}
              selected={context.item.nodeId === props.state.selectedNodeId}
              focused={context.focused}
              disabled={!context.item.category && !context.item.nodeId && props.state.readonly}
              actions={
                context.item.placement?.kind === 'component' ? (
                  <TreeActionButton
                    icon={context.item.favorite ? 'star' : 'star-off'}
                    label={`Toggle favorite ${context.item.label}`}
                    onClick={() =>
                      props.commands.call('toggleComponentFavorite', context.item.label)
                    }
                  />
                ) : undefined
              }
            />
          </div>
        )}
        class="h-full"
      />
    </div>
  )
}
function LibrarySection(props: {
  id: FlowLibrarySection
  title: string
  entries: Row[]
  loading?: boolean
  action?: import('@solidjs/web').JSX.Element
  state: FlowSnapshot
  commands: FlowCommands
}) {
  const open = () => props.state.librarySections[props.id] || !!props.state.query.trim()
  return (
    <>
      <SectionHeader
        title={props.title}
        count={props.entries.length}
        headerActions={props.action}
        expanded={open()}
        onExpandedChange={() => props.commands.call('toggleLibrarySection', props.id)}
      />
      <Show when={open()}>
        <Show
          when={props.entries.length}
          fallback={
            <Show
              when={props.loading}
              fallback={<Empty variant="inline" compact title="No matching entries" />}
            >
              <LoadingState label="Loading from the language server…" />
            </Show>
          }
        >
          <LibraryRows
            rows={props.entries}
            label={props.title}
            state={props.state}
            commands={props.commands}
          />
        </Show>
      </Show>
    </>
  )
}
export function FlowLibrary(props: { state: FlowSnapshot; commands: FlowCommands }) {
  const open = (section: FlowLibrarySection) =>
    props.state.librarySections[section] || !!props.state.query.trim()
  const rows = createMemo<Row[]>(() =>
    props.state.componentLibraryGroups.flatMap(group => [
      {
        id: `category:${group.id}`,
        label: group.label,
        icon: 'folder',
        category: group.id,
        expanded: props.state.componentCategorySections[group.id]
      },
      ...(props.state.componentCategorySections[group.id]
        ? group.entries.map(([name, value]) => ({
            id: `component:${name}`,
            label: name,
            icon: 'box',
            depth: 1,
            placement: { kind: 'component' as const, name, value },
            favorite: props.state.componentFavorites.includes(name)
          }))
        : [])
    ])
  )
  return (
    <aside class="flex h-full min-h-0 flex-col text-[var(--salp-text)]" aria-label="Flow library">
      <div class="p-2" ref={element => props.commands.bind('librarySearchContainer', element)}>
        <Input
          size="sm"
          leading={<Icon name="search" />}
          ariaLabel="Search Flow library and graph"
          placeholder="Search components, events, filters, or nodes"
          value={props.state.query}
          onValueChange={query => props.commands.set('query', query)}
          inputProps={{ onKeyDown: event => props.commands.call('onLibrarySearchKeydown', event) }}
        />
        <Show when={props.state.query}>
          <div class="mt-1 flex items-center text-3xs text-[var(--salp-text-muted)]">
            <span class="min-w-0 flex-1 truncate" role="status">
              {props.state.searchResultLabel}
            </span>
            <ToolbarButton
              size="xs"
              icon="arrow-up"
              label="Previous graph match"
              disabled={!props.state.searchMatches.length}
              onClick={() => props.commands.call('nextSearchMatch', -1)}
            />
            <ToolbarButton
              size="xs"
              icon="arrow-down"
              label="Next graph match"
              disabled={!props.state.searchMatches.length}
              onClick={() => props.commands.call('nextSearchMatch', 1)}
            />
          </div>
        </Show>
      </div>
      <div class="min-h-0 flex-1 overflow-auto">
        <SectionHeader
          title="Add component"
          count={props.state.componentLibraryResultCount}
          expanded={open('components')}
          onExpandedChange={() => props.commands.call('toggleLibrarySection', 'components')}
          headerActions={
            <Select
              size="xs"
              ariaLabel="Component library filter"
              value={props.state.componentLibraryFilter}
              onValueChange={value =>
                props.commands.set(
                  'componentLibraryFilter',
                  (value ?? 'all') as 'all' | 'favorites' | 'recent'
                )
              }
              options={[
                { label: 'All', value: 'all' },
                { label: 'Favorites', value: 'favorites' },
                { label: 'Recent', value: 'recent' }
              ]}
              class="w-24"
            />
          }
        />
        <Show when={open('components')}>
          <Show
            when={rows().length}
            fallback={
              <Show
                when={props.state.componentCatalogLoading}
                fallback={<Empty variant="inline" compact title="No matching components" />}
              >
                <LoadingState label="Loading components…" />
              </Show>
            }
          >
            <LibraryRows
              rows={rows()}
              label="Components"
              state={props.state}
              commands={props.commands}
            />
          </Show>
        </Show>
        <LibrarySection
          id="built-in-events"
          title="Built-in events"
          action={
            <ToolbarButton
              icon="plus"
              label="Add event"
              size="xs"
              disabled={props.state.readonly}
              onClick={() => props.commands.call('addNewEvent')}
            />
          }
          entries={props.state.filteredEventLibrary.map(name => ({
            id: name,
            label: name,
            icon: 'zap',
            placement: { kind: 'event', name }
          }))}
          loading={props.state.builtInEventsLoading}
          state={props.state}
          commands={props.commands}
        />
        <LibrarySection
          id="event-responses"
          title="Event response nodes"
          entries={props.state.filteredEventResponseCatalog.map(entry => ({
            id: entry.name,
            label: entry.label,
            icon: 'git-branch-plus',
            placement: { kind: 'response', entry }
          }))}
          loading={props.state.eventResponseCatalogLoading}
          state={props.state}
          commands={props.commands}
        />
        <LibrarySection
          id="filters"
          title="Filters"
          entries={props.state.filteredFilterCatalog.map(entry => ({
            id: entry.description,
            label: entry.label,
            icon: 'filter',
            placement: { kind: 'response', entry }
          }))}
          loading={props.state.filterCatalogLoading}
          state={props.state}
          commands={props.commands}
        />
        <LibrarySection
          id="graph-nodes"
          title="Graph nodes"
          entries={props.state.searchMatches.map(node => ({
            id: node.id,
            label: node.label,
            icon: 'circle',
            nodeId: node.id
          }))}
          state={props.state}
          commands={props.commands}
        />
      </div>
    </aside>
  )
}

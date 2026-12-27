import { For, Show } from 'solid-js'
import {
  GraphChip,
  GraphField,
  GraphFrame,
  GraphFrameItem,
  GraphFrameSection,
  ToolbarButton
} from '@salpland/ui'
import { isFlowGroupPort } from '@salpland/editor-flow'
import type { FlowNodeView } from '../../../app/features/flow/flowCanvasView'
import type { FlowCommands, FlowSnapshot } from './contracts'
import { FlowPort } from './FlowPort'

type GroupView = FlowSnapshot['groupViews'][number]

const ACCENTS: Record<GroupView['kind'], string> = {
  root: '#0ea5e9',
  group: '#8b5cf6',
  permutation: '#f59e0b'
}

function ComponentItem(props: {
  view: FlowNodeView
  state: FlowSnapshot
  commands: FlowCommands
  floating?: boolean
  dragging?: boolean
}) {
  return (
    <GraphFrameItem
      icon={props.view.icon}
      title={props.view.name}
      ariaLabel={props.view.ariaLabel}
      selected={props.view.selected}
      dragging={props.dragging}
      class={
        props.floating ? 'absolute z-30 shadow-lg ring-1 ring-[var(--salp-accent)]' : undefined
      }
      style={
        props.floating
          ? {
              left: `${props.view.x}px`,
              top: `${props.view.y}px`,
              width: `${props.view.width}px`,
              background: 'var(--salp-graph-node)'
            }
          : undefined
      }
      data-flow-node
      data-flow-node-id={props.view.id}
      onPointerDown={event => props.commands.call('onNodePointerDown', event, props.view.node)}
      onClick={event => props.commands.call('onNodeClick', event, props.view.node)}
      onPointerEnter={() => props.commands.call('onNodeHover', props.view.id)}
      onPointerLeave={() => props.commands.call('onNodeHover', null)}
      onDblClick={event => {
        event.stopPropagation()
        props.commands.call('onNodeDoubleClick', props.view.node)
      }}
      onKeyDown={event => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' '))
          return
        event.preventDefault()
        props.commands.call('selectNode', props.view.node)
      }}
      fields={
        <Show when={props.view.fields.length}>
          <span class="flex w-[52%] min-w-0 flex-none items-center gap-1.5">
            <For each={props.view.fields} keyed={field => field.pointer}>
              {field => (
                <span class="flex min-w-0 flex-1">
                  <GraphField
                    compact
                    label={field().name}
                    type={field().type}
                    value={field().value}
                    readonly={props.state.readonly}
                    onCommit={value =>
                      void props.commands.call(
                        'editNodeField',
                        props.view.id,
                        field().pointer,
                        value
                      )
                    }
                  />
                </span>
              )}
            </For>
          </span>
        </Show>
      }
      pins={props.view.ports
        .filter(port => port.port.direction === 'output' && !isFlowGroupPort(port.port))
        .map(port => ({
          key: port.id,
          label: port.label,
          pin: <FlowPort view={props.view} port={port} commands={props.commands} />
        }))}
    />
  )
}

/** A component group as one card; its components are rows that carry their trigger pins. */
function BackLinks(props: { group: GroupView; commands: FlowCommands }) {
  return (
    <>
      <span class="flex-none text-2xs text-[var(--salp-text-muted)]">Used by</span>
      <For
        each={props.group.references}
        keyed={reference => `${reference.operation}:${reference.eventId}`}
      >
        {reference => (
          <GraphChip
            label={reference().name}
            accessibleLabel={`${reference().operation === 'add' ? 'Added by' : 'Removed by'} ${reference().event}`}
            color="#ec4899"
            operation={reference().operation}
            readonly
            onActivate={() => props.commands.call('selectNodeById', reference().eventId)}
          />
        )}
      </For>
    </>
  )
}

export function FlowGroupCard(props: {
  group: GroupView
  views: ReadonlyMap<string, FlowNodeView>
  state: FlowSnapshot
  commands: FlowCommands
  highlighted: boolean
  dimmed?: boolean
}) {
  const floating = (id: string) => props.state.floatingComponentId === id
  return (
    <>
      <GraphFrame
        x={props.group.rect.x}
        y={props.group.rect.y}
        width={props.group.rect.width}
        height={props.group.rect.height}
        accent={ACCENTS[props.group.kind]}
        icon={
          props.group.kind === 'root'
            ? 'boxes'
            : props.group.kind === 'permutation'
              ? 'git-fork'
              : 'folder'
        }
        prefix={props.group.prefix}
        title={props.group.name}
        count={props.group.count}
        collapsed={props.group.collapsed}
        selected={props.group.selected}
        highlighted={props.highlighted}
        dimmed={props.dimmed}
        footer={
          props.group.references.length ? (
            <BackLinks group={props.group} commands={props.commands} />
          ) : undefined
        }
        dropTarget={props.state.componentDropGroupId === props.group.group.id}
        ariaLabel={`Component group ${props.group.name}`}
        data-flow-group-id={props.group.group.id}
        empty={props.group.count ? undefined : 'Drop components here'}
        headerProps={{
          role: 'button',
          tabindex: 0,
          'aria-pressed': props.group.selected ? 'true' : 'false',
          onPointerDown: event =>
            props.commands.call('onGroupPointerDown', event, props.group.group),
          onDblClick: event => {
            event.stopPropagation()
            if (props.group.editable) props.commands.call('renameGroup', props.group.group.id)
          },
          onKeyDown: event => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            props.commands.call('selectGroup', props.group.group)
          }
        }}
        actions={
          <>
            <Show when={!props.state.readonly && props.state.zoomTier !== 'far'}>
              <ToolbarButton
                size="xs"
                icon="plus"
                label={`Add a component to ${props.group.name}`}
                tooltip="Add component"
                onPointerDown={event => event.stopPropagation()}
                onClick={() => props.commands.call('addComponentToGroup', props.group.group.id)}
              />
            </Show>
            <Show when={props.group.editable && props.state.zoomTier !== 'far'}>
              <ToolbarButton
                size="xs"
                icon="pencil"
                label="Rename group"
                disabled={props.state.readonly}
                onPointerDown={event => event.stopPropagation()}
                onClick={() => props.commands.call('renameGroup', props.group.group.id)}
              />
            </Show>
            <ToolbarButton
              size="xs"
              icon={props.group.collapsed ? 'chevron-right' : 'chevron-down'}
              label={`${props.group.collapsed ? 'Expand' : 'Collapse'} ${props.group.name}`}
              tooltip={props.group.collapsed ? 'Expand' : 'Collapse'}
              onPointerDown={event => event.stopPropagation()}
              onClick={() => props.commands.call('toggleGroupCollapsed', props.group.group.id)}
            />
          </>
        }
      >
        <For each={props.group.sections} keyed={section => section.key}>
          {section => (
            <>
              <Show when={section().label}>
                <GraphFrameSection label={section().label} />
              </Show>
              <For each={section().componentIds} keyed={id => id}>
                {id => (
                  <Show when={props.views.get(id())}>
                    {view => (
                      <ComponentItem
                        view={view()}
                        state={props.state}
                        commands={props.commands}
                        dragging={floating(id())}
                      />
                    )}
                  </Show>
                )}
              </For>
            </>
          )}
        </For>
      </GraphFrame>
      <For
        each={props.group.sections.flatMap(section => section.componentIds).filter(floating)}
        keyed={id => id}
      >
        {id => (
          <Show when={props.views.get(id())}>
            {view => (
              <ComponentItem view={view()} state={props.state} commands={props.commands} floating />
            )}
          </Show>
        )}
      </For>
    </>
  )
}

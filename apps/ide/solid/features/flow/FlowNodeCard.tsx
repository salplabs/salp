import { For, Match, Show, Switch } from 'solid-js'
import {
  GraphChip,
  GraphChipAdd,
  GraphField,
  GraphNode,
  GraphRow,
  ToolbarButton,
  type MenuItem
} from '@salpland/ui'
import type { FlowGroupChip, FlowNodeRow } from '@salpland/editor-flow'
import type { FlowNodeView } from '../../../app/features/flow/flowCanvasView'
import type { FlowCommands, FlowSnapshot } from './contracts'
import { FlowPort } from './FlowPort'
import { flowSplitIdentifier } from '../../../app/features/flow/flowCanvasView'

const GROUP_COLOR = '#8b5cf6'

type CardProps = {
  view: FlowNodeView
  state: FlowSnapshot
  commands: FlowCommands
  hoveredGroupId: string | null
  onHoverGroup: (groupId: string | null) => void
  dimmed?: boolean
}

/** Menu of component groups a chip row can add or remove. */
function groupMenu(props: CardProps, ownerPointer: string): MenuItem[][] {
  const groups = props.state.groupChoices.filter(
    group => group.label !== 'Root components' && !group.id.endsWith(':components')
  )
  const items = (operation: 'add' | 'remove') =>
    groups.map(group => ({
      id: `${operation}:${group.id}`,
      label: `${operation === 'add' ? 'Add' : 'Remove'} ${group.label.replace(/^Group · /, '')}`,
      iconName: operation === 'add' ? 'plus' : 'minus',
      onSelect: () => void props.commands.call('addGroupChange', ownerPointer, group.id, operation)
    }))
  return groups.length
    ? [items('add'), items('remove')]
    : [[{ id: 'none', label: 'Create a component group first', disabled: true }]]
}

function Chip(props: CardProps & { chip: FlowGroupChip }) {
  // The namespace repeats on every chip; the accessible label keeps the full identifier.
  return (
    <GraphChip
      label={flowSplitIdentifier(props.chip.group).name}
      accessibleLabel={props.chip.group}
      color={GROUP_COLOR}
      operation={props.chip.operation}
      active={props.hoveredGroupId === props.chip.groupId}
      readonly={props.state.readonly}
      onActivate={() => props.commands.call('revealGroup', props.chip.groupId)}
      onToggleOperation={() => void props.commands.call('toggleGroupChip', props.chip.edgeId)}
      onRemove={() => void props.commands.call('removeGroupChip', props.chip.edgeId)}
      onHoverChange={hovering => props.onHoverGroup(hovering ? props.chip.groupId : null)}
    />
  )
}

function Row(props: CardProps & { row: FlowNodeRow }) {
  const port = (id: string | undefined) =>
    id ? props.view.ports.find(candidate => candidate.id === id) : undefined
  const pin = (id: string | undefined) => {
    const entry = port(id)
    return entry ? <FlowPort view={props.view} port={entry} commands={props.commands} /> : undefined
  }
  return (
    <Switch>
      <Match when={props.row.kind === 'pins' && props.row}>
        {pins => (
          <GraphRow
            input={pin(pins().input?.id)}
            label={port(pins().input?.id)?.label}
            output={pin(pins().output?.id)}
            outputLabel={port(pins().output?.id)?.label}
          />
        )}
      </Match>
      <Match when={props.row.kind === 'field' && props.row}>
        {entry => (
          <GraphRow>
            <GraphField
              label={entry().field.name}
              type={entry().field.type}
              value={entry().field.value}
              options={entry().field.options}
              readonly={props.state.readonly}
              onCommit={value =>
                void props.commands.call(
                  'editNodeField',
                  props.view.id,
                  entry().field.pointer,
                  value
                )
              }
            />
          </GraphRow>
        )}
      </Match>
      <Match when={props.row.kind === 'step' && props.row}>
        {step => (
          <GraphRow output={pin(step().output?.id)} outputLabel={step().output ? 'if' : undefined}>
            <Show
              when={step().weight !== undefined}
              fallback={
                <span class="min-w-0 flex-1 truncate font-medium text-[var(--salp-text-toned)]">{`Step ${step().index + 1}`}</span>
              }
            >
              <GraphField
                label={`Branch ${step().index + 1}`}
                type="number"
                value={step().weight}
                readonly={props.state.readonly}
                onCommit={value =>
                  void props.commands.call('setStepWeight', step().pointer, Number(value))
                }
              />
            </Show>
            <Show when={!props.state.readonly}>
              <GraphChipAdd
                ariaLabel={`Change groups in step ${step().index + 1}`}
                groups={groupMenu(props, step().pointer)}
              />
            </Show>
          </GraphRow>
        )}
      </Match>
      <Match when={props.row.kind === 'groups' && props.row}>
        {groups => (
          <GraphRow class="gap-1 overflow-hidden ps-4">
            <Show when={!groups().chips.length}>
              <span class="text-2xs text-[var(--salp-text-muted)]">No group changes</span>
            </Show>
            <For each={groups().chips} keyed={chip => chip.edgeId}>
              {chip => <Chip {...props} chip={chip()} />}
            </For>
            <Show when={groups().addable && !props.state.readonly}>
              <GraphChipAdd
                ariaLabel="Add or remove a component group"
                groups={groupMenu(props, groups().ownerPointer)}
              />
            </Show>
          </GraphRow>
        )}
      </Match>
    </Switch>
  )
}

/** Stable card identity; semantic zoom changes detail without replacing its pointer owner. */
export function FlowNodeCard(props: CardProps) {
  const canAddResponse = () =>
    !props.state.readonly &&
    props.view.ports.some(
      port =>
        port.port.direction === 'output' &&
        port.port.connectionType === 'response' &&
        port.port.kind !== 'filter'
    )
  const kind = () =>
    props.view.node.kind === 'event'
      ? undefined
      : props.view.subtitle && props.view.node.kind !== 'response'
        ? props.view.subtitle
        : props.view.kindLabel
  return (
    <GraphNode
      x={props.view.x}
      y={props.view.y}
      width={props.view.width}
      height={props.view.height}
      accent={props.view.accent}
      icon={props.view.icon}
      prefix={props.view.prefix}
      title={props.view.name}
      kind={kind()}
      badge={
        props.view.hiddenChildren ? (
          <span class="flex-none rounded-full bg-[color-mix(in_srgb,var(--graph-accent)_22%,transparent)] px-1.5 text-2xs font-semibold">{`+${props.view.hiddenChildren}`}</span>
        ) : undefined
      }
      selected={props.view.selected}
      primary={props.view.primary}
      related={props.view.related}
      dimmed={props.dimmed}
      actions={
        canAddResponse() ? (
          <ToolbarButton
            size="xs"
            icon="plus"
            label={`Add a response to ${props.view.name}`}
            tooltip="Add response"
            onPointerDown={event => event.stopPropagation()}
            onClick={() => props.commands.call('addResponseTo', props.view.id)}
          />
        ) : undefined
      }
      dashed={props.view.draft || props.view.node.kind === 'raw'}
      ariaLabel={props.view.ariaLabel}
      aria-pressed={props.view.selected ? 'true' : 'false'}
      data-flow-node
      data-flow-node-id={props.view.id}
      data-selected={props.view.selected ? '' : undefined}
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
    >
      <For each={props.view.rows} keyed={row => row.key}>
        {row => <Row {...props} row={row()} />}
      </For>
    </GraphNode>
  )
}

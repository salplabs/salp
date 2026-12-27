import { createSignal, For, Show } from 'solid-js'
import {
  Button,
  Empty,
  Icon,
  Input,
  LoadingState,
  NumberField,
  Select,
  TooltipArea,
  ToolbarButton
} from '@salpland/ui'
import { formIssuesByPointer } from '@salpland/editor-json-form'
import { flowNodeDisplay } from '../../../app/features/flow/flowCanvasView'
import type { FlowConnectionReference } from '../../../app/features/flow/flowInspectorModel'
import { SolidJsonForm } from '../json-form/SolidJsonForm'
import { useObservedValue as useFormValue } from '../../utils/useObservedValue'
import type { FlowSnapshot, FlowCommands } from './contracts'
import { flowStyles as s } from './styles'

function References(props: {
  title: string
  entries: FlowConnectionReference[]
  empty?: string
  commands: FlowCommands
}) {
  return (
    <section class="space-y-1">
      <h3 class={s.label}>{props.title}</h3>
      <For each={props.entries}>
        {entry => (
          <button
            type="button"
            class={s.row}
            onClick={() => props.commands.call('selectNodeById', entry.nodeId)}
          >
            <Icon name={entry.icon} />
            <span class="min-w-0 flex-1 truncate">{entry.label}</span>
            <span class="text-3xs text-[var(--salp-text-muted)]">{entry.detail}</span>
          </button>
        )}
      </For>
      <Show when={!props.entries.length && props.empty}>
        <p class="text-xs text-[var(--salp-text-muted)]">{props.empty}</p>
      </Show>
    </section>
  )
}
export function FlowInspector(props: { state: FlowSnapshot; commands: FlowCommands }) {
  const [name, setName] = createSignal('', { ownedWrite: true })
  const node = () => props.state.selectedNode
  const mode = () =>
    props.state.selectedEdge
      ? 'edge'
      : props.state.selection.length > 1
        ? 'multiple'
        : (node()?.kind ?? 'empty')
  const display = () => (node() ? flowNodeDisplay(node()!) : null)
  useFormValue(
    () => (node()?.kind === 'event' ? (node()?.summary ?? '') : ''),
    value => {
      setName(value)
    }
  )
  const commitName = () => {
    if (node()?.kind !== 'event') return
    const next = name().trim(),
      current = node()?.summary ?? ''
    if (!next || next === current) setName(current)
    else props.commands.call('renameSelectedEvent', next)
  }

  const form = () => (mode() === 'component' ? props.state.componentForm : props.state.responseForm)
  const component = () => mode() === 'component'
  return (
    <aside
      class="flex h-full min-h-0 flex-col text-[var(--salp-text)]"
      aria-label="Flow inspector"
      data-flow-inspector
    >
      <Show when={mode() !== 'empty'}>
        <header class="flex shrink-0 items-start gap-2 border-b border-[var(--salp-border)] p-3">
          <Icon name={mode() === 'edge' ? 'spline' : (display()?.icon ?? 'box-select')} />
          <div class="min-w-0 flex-1">
            <p class={s.label}>
              {mode() === 'edge' ? 'Connection' : (display()?.kindLabel ?? 'Selection')}
            </p>
            <h2 class="truncate text-sm font-medium">
              {mode() === 'edge'
                ? (props.state.selectedEdge?.label ?? props.state.selectedEdge?.kind)
                : mode() === 'multiple'
                  ? `${props.state.selection.length} nodes`
                  : display()?.title}
            </h2>
            <Show
              when={
                node() &&
                !['edge', 'multiple'].includes(mode()) &&
                !node()?.pointer.startsWith('draft:')
              }
            >
              <TooltipArea as="div" content={node()?.pointer} class="min-w-0">
                <p class="truncate font-mono text-3xs text-[var(--salp-text-muted)]">
                  {node()?.pointer}
                </p>
              </TooltipArea>
            </Show>
          </div>
          <Show when={mode() !== 'edge'}>
            <ToolbarButton
              size="xs"
              icon="focus"
              label="Focus on canvas"
              shortcuts={['F']}
              onClick={() => props.commands.call('fitSelection')}
            />
          </Show>
          <Show when={props.state.selection.length}>
            <ToolbarButton
              size="xs"
              icon="copy"
              label="Duplicate selection"
              disabled={props.state.readonly || !props.state.canDuplicate}
              onClick={() => props.commands.call('duplicateSelected')}
            />
          </Show>
          <ToolbarButton
            size="xs"
            icon="trash-2"
            label={mode() === 'edge' ? 'Delete connection' : 'Delete selection'}
            tone="danger"
            disabled={
              props.state.readonly ||
              (mode() === 'edge' ? !props.state.canDeleteSelectedEdge : !props.state.canDelete)
            }
            onClick={() => props.commands.call('deleteSelection')}
          />
        </header>
      </Show>
      <div class="min-h-0 flex-1 overflow-auto">
        <Show when={mode() === 'empty'}>
          <section class={s.section}>
            <h3 class={s.label}>Entity</h3>
            <div class="grid grid-cols-2 gap-2">
              <For each={Object.entries(props.state.entityStats)}>
                {entry => (
                  <div class={s.stat}>
                    <strong class="mr-1 text-[var(--salp-text-highlighted)]">{entry[1]}</strong>
                    {entry[0]}
                  </div>
                )}
              </For>
            </div>
            {/* An empty graph already offers these on the canvas; repeat them only once there is something to inspect. */}
            <Show when={props.state.hasFlowContent}>
              <div class="flex flex-wrap gap-1">
                <Button
                  size="sm"
                  icon="plus"
                  disabled={props.state.readonly}
                  onClick={() => props.commands.call('openQuickAdd')}
                >
                  Add node…
                </Button>
                <Button
                  size="sm"
                  icon="zap"
                  disabled={props.state.readonly}
                  onClick={() => props.commands.call('addNewEvent')}
                >
                  Event
                </Button>
                <Button
                  size="sm"
                  icon="folder-plus"
                  disabled={props.state.readonly}
                  onClick={() => props.commands.call('addGroup')}
                >
                  Group
                </Button>
              </div>
            </Show>
            <p class="text-xs leading-5 text-[var(--salp-text-muted)]">
              Select a node to edit its properties. Drag from a port to connect nodes, or press
              Space on the canvas to create one.
            </p>
          </section>
        </Show>
        <Show when={mode() === 'multiple'}>
          <section class={s.section}>
            <p class="text-xs text-[var(--salp-text-muted)]">
              Drag any selected card to move the selection together.
            </p>
            <div class="grid grid-cols-3 gap-1">
              <For
                each={
                  [
                    'left',
                    'center',
                    'right',
                    'top',
                    'middle',
                    'bottom',
                    'distribute-horizontal',
                    'distribute-vertical'
                  ] as const
                }
              >
                {alignment => (
                  <Button
                    size="xs"
                    disabled={
                      props.state.readonly ||
                      props.state.alignableSelection.length <
                        (alignment.startsWith('distribute') ? 3 : 2)
                    }
                    onClick={() => props.commands.call('alignSelection', alignment)}
                  >
                    {alignment}
                  </Button>
                )}
              </For>
            </div>
          </section>
        </Show>
        <Show when={mode() === 'edge'}>
          <section class={s.section}>
            <For
              each={[props.state.selectedEdge?.from, props.state.selectedEdge?.to].filter(
                (id): id is string => !!id
              )}
            >
              {id => (
                <Button
                  size="xs"
                  variant="link"
                  onClick={() => props.commands.call('selectNodeById', id)}
                >
                  {props.state.graph.nodes.find(node => node.id === id)?.label ?? id}
                </Button>
              )}
            </For>
            <Show when={props.state.selectedGroupEdge}>
              <Select
                size="sm"
                label="Operation"
                ariaLabel="Connection operation"
                value={props.state.selectedGroupEdge?.label ?? null}
                options={[
                  { label: 'Add component group', value: 'add' },
                  { label: 'Remove component group', value: 'remove' }
                ]}
                disabled={props.state.readonly}
                onValueChange={value => {
                  if (value === 'add' || value === 'remove')
                    props.commands.call('changeSelectedEdgeOperation', value)
                }}
              />
            </Show>
            <Show when={props.state.selectedEdge?.dataPointer}>
              <NumberField
                size="sm"
                label="Randomize weight"
                ariaLabel="Randomize branch weight"
                value={props.state.selectedEdge?.data?.weight ?? 1}
                min={0}
                disabled={props.state.readonly}
                onValueChange={value => props.commands.call('changeSelectedEdgeWeight', value ?? 1)}
              />
            </Show>
            <Show when={!props.state.canDeleteSelectedEdge}>
              <p class="text-xs text-[var(--salp-text-muted)]">
                Remove this connection from its receiving port.
              </p>
            </Show>
          </section>
        </Show>
        <Show when={mode() === 'component'}>
          <div class={s.section}>
            <Select
              size="sm"
              label="Component group"
              ariaLabel="Component group"
              value={props.state.selectedGroupId}
              options={props.state.groupChoices.map(group => ({
                label: group.label.replace(/^Group · /, ''),
                value: group.id
              }))}
              disabled={props.state.readonly}
              onValueChange={value => {
                if (value) props.commands.call('onGroupChange', value)
              }}
            />
          </div>
        </Show>
        <Show when={mode() === 'component' || ['response', 'filter'].includes(mode())}>
          <section class={s.section}>
            <Show when={node()?.pointer.startsWith('draft:')}>
              <p class="text-xs text-[var(--salp-text-muted)]">
                This draft is not in the entity yet. Configure it, then connect its port to an
                event, sequence or condition slot.
              </p>
            </Show>
            <Show
              when={form()}
              fallback={
                <Show
                  when={props.state.schemaLoading}
                  fallback={
                    <Empty
                      variant="inline"
                      compact
                      title="Schema unavailable"
                      description="Visual property editing requires a schema from the language server."
                      icon="triangle-alert"
                    />
                  }
                >
                  <LoadingState label="Loading schema…" />
                </Show>
              }
            >
              {value => (
                <SolidJsonForm
                  schema={value().schema}
                  value={value().value}
                  rootPointer={value().pointer}
                  rootLabel={value().rootLabel}
                  readOnly={props.state.readonly}
                  diagnostics={
                    component()
                      ? formIssuesByPointer(props.state.componentModel?.diagnostics ?? [])
                      : undefined
                  }
                  loadOptions={props.commands.loadOptions}
                  codeOptions={props.commands.codeOptions}
                  commandForKey={props.commands.commandForKey}
                  documentKey={props.state.documentKey}
                  filePath={props.state.filePath}
                  onEdit={edit => {
                    if (component()) props.commands.call('applyComponentEdit', edit)
                    else props.commands.call('applyResponseEdit', edit)
                  }}
                />
              )}
            </Show>
          </section>
        </Show>
        <Show when={mode() === 'event'}>
          <section class={s.section}>
            <Input
              label="Event name"
              ariaLabel="Event name"
              value={name()}
              onValueChange={setName}
              disabled={props.state.readonly}
              inputProps={{
                onBlur: commitName,
                onKeyDown: event => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    commitName()
                  }
                }
              }}
            />
            <p class="text-xs text-[var(--salp-text-muted)]">
              {`${props.state.eventResponseCount} responses`}
            </p>
            <References
              title="Triggered by"
              entries={props.state.eventTriggeredBy}
              empty="Nothing in this entity triggers this event; built-in events can be raised by the game."
              commands={props.commands}
            />
            <References
              title="Component group changes"
              entries={props.state.eventGroupChanges}
              commands={props.commands}
            />
          </section>
        </Show>
        <Show when={mode() === 'group'}>
          <section class={s.section}>
            <p class="text-xs">
              {`${props.state.selectedGroupComponentCount} components · ${props.state.groupReferencedBy.length} references`}
            </p>
            <Show when={node()?.label !== 'Root components'}>
              <Button
                size="sm"
                icon="pencil"
                disabled={props.state.readonly}
                onClick={() => props.commands.call('renameGroup', node()!.id)}
              >
                Rename group…
              </Button>
              <References
                title="Added or removed by"
                entries={props.state.groupReferencedBy}
                empty="No event adds this group, so its components never become active."
                commands={props.commands}
              />
            </Show>
          </section>
        </Show>
        <Show when={mode() === 'sequence' || mode() === 'randomize'}>
          <section class={s.section}>
            <p class="text-xs leading-5 text-[var(--salp-text-muted)]">
              {mode() === 'sequence'
                ? 'Every step runs in order. Connect responses to append a step; filters gate all responses in their step.'
                : 'One branch is chosen at random, weighted by its weight. Edit weights and group changes directly on the card.'}
            </p>
          </section>
        </Show>
        <Show when={mode() === 'raw' || mode() === 'permutation'}>
          <section class={s.section}>
            <p class="text-xs text-[var(--salp-text-muted)]">
              This value has no visual editor. Edit it in the text editor.
            </p>
            <Button size="sm" icon="file-code" onClick={() => props.commands.openSource()}>
              Open text editor
            </Button>
          </section>
        </Show>
      </div>
    </aside>
  )
}

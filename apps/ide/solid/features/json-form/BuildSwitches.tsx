import { createMemo, createSignal, For, Show } from 'solid-js'
import type { TransformerEdit } from '@salplabs/editor-json-form'
import { Button, Icon, Select, Switch } from '@salplabs/ui'
import {
  changeDebugEvents,
  changeDebugId,
  debugEvents,
  inWords,
  statementIssues,
  type DebugTargets
} from '../../../app/features/json-form/buildSettings'
import type { JsonPane } from '../../../app/features/json-form/jsonPane'
import { FormIssues } from './FormIssues'
import { MOST_RESULTS, SearchButton } from './SearchButton'

/** A switch for a statement that is there or not. */
function StatementSwitch(props: {
  pane: JsonPane
  name: string
  label: string
  description?: string
}) {
  const { pane } = props
  const find = () => pane.transformers.statements.findIndex(({ name }) => name === props.name)
  const issues = createMemo(() => {
    const statement = pane.transformers.statements[find()]
    if (!statement) return []
    const text = pane.transformers.textOf(statement)
    return statementIssues(pane.transformerProblems(), statement, text).map(inWords)
  })
  const toggle = (isOn: boolean) => {
    const { transformers } = pane
    if (isOn) {
      const statement = { name: props.name, arguments: [], options: {} }
      transformers.edit({ kind: 'add', statement })
      return
    }
    // The same statement can be there twice.
    const statements = transformers.state.now?.comment?.statements ?? []
    const edits: TransformerEdit[] = []
    for (let index = statements.length - 1; index >= 0; index--)
      if (statements[index]!.name === props.name) edits.push({ kind: 'remove', index })
    transformers.editAll(edits)
  }
  return (
    <>
      <Switch
        size="sm"
        label={props.label}
        description={props.description}
        checked={find() >= 0}
        disabled={pane.isReadonly.value}
        onCheckedChange={toggle}
      />
      <Show when={issues().length}>
        <FormIssues issues={issues()} />
      </Show>
    </>
  )
}

export function LeaveOut(props: { pane: JsonPane }) {
  return (
    <div class="flex flex-col gap-1.5">
      <StatementSwitch
        pane={props.pane}
        name="omit"
        label="Leave this file out of the build"
        description="For templates other files build on"
      />
    </div>
  )
}

export function DebugMessages(props: { pane: JsonPane }) {
  const { pane } = props
  const isOn = () => pane.transformers.statements.some(({ name }) => name === 'debug')
  const targets = createMemo(() => (isOn() ? pane.debugTargets() : null))
  const events = createMemo(() => debugEvents(pane.transformers.statements))
  const [isPicking, setPicking] = createSignal(false)
  const change = (next: readonly string[]) => {
    pane.transformers.editAll(changeDebugEvents(pane.transformers.statements, next))
  }
  const search = () => {
    const chosen = new Set(events())
    const known = (targets()?.names ?? []).filter(name => !chosen.has(name))
    return (query: string) => {
      const needle = query.toLowerCase()
      const found = known.filter(name => name.toLowerCase().includes(needle))
      const isNew = query !== '' && !known.includes(query) && !chosen.has(query)
      const typed = isNew ? [{ id: query, label: `Use “${query}”` }] : []
      return [
        {
          id: 'events',
          label: 'Events of this file',
          items: found.slice(0, MOST_RESULTS).map(name => ({ id: name, label: name }))
        },
        { id: 'typed', label: 'Another event', items: typed }
      ]
    }
  }
  return (
    <div class="flex flex-col gap-1.5">
      <StatementSwitch pane={pane} name="debug" label="Show debug messages in the game" />
      <Show when={targets()?.kind !== 'events' && targets()}>
        {animations => <DebugAnimations pane={pane} targets={animations()} />}
      </Show>
      <Show when={targets()?.kind === 'events' || (!targets() && events().length)}>
        <div class="flex flex-wrap items-center gap-1 ps-10">
          <Show
            when={events().length}
            fallback={
              <span class="me-2 text-xs text-[var(--salp-text-muted)]">For every event</span>
            }
          >
            <For each={events()}>
              {event => (
                <Button
                  size="xs"
                  variant="soft"
                  class="max-w-full"
                  aria-label={`Remove ${event}`}
                  trailing={<Icon name="x" size={12} />}
                  disabled={pane.isReadonly.value}
                  onClick={() => change(events().filter(name => name !== event))}
                >
                  {event}
                </Button>
              )}
            </For>
          </Show>
          <SearchButton
            label={events().length ? 'Add event…' : 'Only some…'}
            placeholder="Find an event"
            disabled={pane.isReadonly.value}
            open={isPicking()}
            onOpenChange={setPicking}
            load={search}
            emptyText="This file has no events"
            onPick={event => change([...events(), event])}
          />
        </div>
      </Show>
    </div>
  )
}

function DebugAnimations(props: { pane: JsonPane; targets: DebugTargets }) {
  const { pane } = props
  const isController = () => props.targets.kind === 'animation_controllers'
  const options = createMemo(() => [
    { value: '', label: isController() ? 'All animation controllers' : 'All animations' },
    ...props.targets.names.map(value => ({ value, label: value }))
  ])
  return (
    <div class="flex flex-col gap-1 ps-10">
      <For each={pane.transformers.statements} keyed={false}>
        {(statement, index) => (
          <Show when={statement().name === 'debug'}>
            <Select
              size="sm"
              ariaLabel={isController() ? 'Animation controller' : 'Animation'}
              options={options()}
              value={statement().options.id ?? ''}
              placeholder={statement().options.id}
              disabled={pane.isReadonly.value}
              onValueChange={id =>
                pane.transformers.edit(
                  changeDebugId(pane.transformers.statements, index, id || null)
                )
              }
            />
          </Show>
        )}
      </For>
    </div>
  )
}

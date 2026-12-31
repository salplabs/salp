import { createMemo, createSignal, For, Show } from 'solid-js'
import { Button, Input, Menu, Select, TagsInput, ToolbarButton } from '@salplabs/ui'
import type { TransformerStatementInfo } from '@salplabs/ide-runtime/protocol'
import { humanizeKey, type TransformerStatementDraft } from '@salplabs/editor-json-form'
import { inWords, isBuiltin, statementIssues } from '../../../app/features/json-form/buildSettings'
import type { JsonPane } from '../../../app/features/json-form/jsonPane'
import { useObservedValue } from '../../utils/useObservedValue'
import { FormIssues } from './FormIssues'

/** What extensions add to a build, and statements that nobody here knows. */
export function ExtensionStatements(props: { pane: JsonPane }) {
  const { pane } = props
  const known = () =>
    (pane.transformers.state.value?.catalog ?? []).filter(({ name }) => !isBuiltin(name))
  const used = createMemo(() =>
    pane.transformers.statements
      .map((statement, index) => ({ statement, index }))
      .filter(({ statement }) => !isBuiltin(statement.name))
  )
  return (
    <Show when={known().length || used().length}>
      <section class="flex flex-col items-start gap-2" aria-label="Extensions">
        <h3 class="text-xs font-medium text-[var(--salp-text-highlighted)]">Extensions</h3>
        <For each={used()} keyed={false}>
          {entry => (
            <ExtensionStatement pane={pane} statement={entry().statement} index={entry().index} />
          )}
        </For>
        <Show when={known().length}>
          <Menu
            disabled={pane.isReadonly.value}
            groups={[
              known().map(({ name, detail }) => ({
                id: name,
                label: name,
                description: detail,
                onSelect: () =>
                  void pane.transformers.edit({
                    kind: 'add',
                    statement: { name, arguments: [], options: {} }
                  })
              }))
            ]}
            renderTrigger={attributes => (
              <Button {...attributes} size="xs" variant="ghost" icon="plus" class="-ms-2">
                Add step…
              </Button>
            )}
          />
        </Show>
      </section>
    </Show>
  )
}

function ExtensionStatement(props: {
  pane: JsonPane
  statement: TransformerStatementInfo
  index: number
}) {
  const { pane } = props
  const isReadonly = () => pane.isReadonly.value
  const descriptor = () =>
    pane.transformers.state.value?.catalog.find(({ name }) => name === props.statement.name)
  const issues = createMemo(() => {
    const text = pane.transformers.textOf(props.statement)
    return statementIssues(pane.transformerProblems(), props.statement, text).map(inWords)
  })
  const [query, setQuery] = createSignal('')
  useObservedValue(
    () => props.statement.name,
    () => {
      setQuery('')
    }
  )
  const update = (change: Partial<TransformerStatementDraft>) => {
    const { name, arguments: values, options } = props.statement
    pane.transformers.edit({
      kind: 'set',
      index: props.index,
      statements: [{ name, arguments: [...values], options: { ...options }, ...change }]
    })
  }
  const setOption = (name: string, value: string) => {
    // Others may be empty on purpose, as in `value=""`.
    const { [name]: _, ...options } = props.statement.options
    update({ options: value === '' ? options : { ...props.statement.options, [name]: value } })
  }
  const argumentLabel = () => descriptor()?.argumentLabel || 'Values'
  return (
    <div class="flex w-full flex-col gap-2">
      <div class="flex items-start gap-2">
        <div class="min-w-0 flex-1">
          <p class="truncate text-ui text-[var(--salp-text-highlighted)]">{props.statement.name}</p>
          <Show when={descriptor()?.detail}>
            <p class="text-2xs text-[var(--salp-text-muted)]">{descriptor()?.detail}</p>
          </Show>
        </div>
        <ToolbarButton
          size="xs"
          icon="trash-2"
          label={`Remove ${props.statement.name}`}
          tooltip="Remove"
          disabled={isReadonly()}
          onClick={() => pane.transformers.edit({ kind: 'remove', index: props.index })}
        />
      </div>
      <Show when={descriptor()?.argumentKind !== 'none' || props.statement.arguments.length}>
        <TagsInput
          size="sm"
          description={false}
          label={argumentLabel()}
          ariaLabel={argumentLabel()}
          value={props.statement.arguments}
          query={query()}
          onQueryChange={setQuery}
          disabled={isReadonly()}
          onValueChange={values => update({ arguments: values })}
          placeholder={descriptor()?.argumentKind === 'path' ? 'Path of a file' : 'Add a value'}
        />
      </Show>
      <Show when={descriptor()?.options.length}>
        <div class="grid grid-cols-2 gap-2">
          <For each={descriptor()?.options} keyed={option => option.name}>
            {option => {
              const value = () => props.statement.options[option().name] ?? ''
              return (
                <Show
                  when={option().values.length}
                  fallback={
                    <TextOption
                      name={option().name}
                      value={value()}
                      disabled={isReadonly()}
                      onCommit={next => setOption(option().name, next)}
                    />
                  }
                >
                  <Select
                    size="sm"
                    label={humanizeKey(option().name)}
                    ariaLabel={humanizeKey(option().name)}
                    value={value() || null}
                    placeholder="Default"
                    clearable
                    options={option()
                      .values.filter(Boolean)
                      .map(value => ({ label: value, value }))}
                    disabled={isReadonly()}
                    onValueChange={next => setOption(option().name, next ?? '')}
                  />
                </Show>
              )
            }}
          </For>
        </div>
      </Show>
      <Show when={issues().length}>
        <FormIssues issues={issues()} />
      </Show>
    </div>
  )
}

/** Writes when somebody is done, so that a name isn't an undo step for each letter. */
function TextOption(props: {
  name: string
  value: string
  disabled: boolean
  onCommit(value: string): void
}) {
  const [draft, setDraft] = createSignal('', { ownedWrite: true })
  useObservedValue(() => props.value, setDraft)
  const commit = () => {
    if (!props.disabled && draft() !== props.value) props.onCommit(draft())
  }
  return (
    <Input
      size="sm"
      label={humanizeKey(props.name)}
      ariaLabel={humanizeKey(props.name)}
      value={draft()}
      disabled={props.disabled}
      placeholder="Default"
      onValueChange={setDraft}
      inputProps={{
        onBlur: commit,
        onKeyDown: event => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          commit()
        }
      }}
    />
  )
}

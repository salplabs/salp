import { createSignal, For, Show } from 'solid-js'
import { Input, Select, TagsInput, ToolbarButton } from '@salpland/ui'
import type {
  TransformerDescriptor,
  TransformerStatementInfo
} from '@salpland/ide-runtime/protocol'
import {
  humanizeKey,
  type FormIssue,
  type TransformerEdit,
  type TransformerStatementDraft
} from '@salpland/editor-json-form'
import { FormIssues } from './FormIssues'
import { useObservedValue as useFormValue } from '../../utils/useObservedValue'

type Props = {
  statement: TransformerStatementInfo
  index: number
  descriptor?: TransformerDescriptor
  issues: readonly FormIssue[]
  readOnly: boolean
  onEdit(edit: TransformerEdit): void
}

export function TransformerStatement(props: Props) {
  const [query, setQuery] = createSignal('')
  useFormValue(
    () => props.statement.name,
    () => {
      setQuery('')
    }
  )
  const update = (change: Partial<TransformerStatementDraft>) => {
    if (!props.readOnly)
      props.onEdit({
        kind: 'set',
        index: props.index,
        statement: {
          name: props.statement.name,
          arguments: [...props.statement.arguments],
          options: { ...props.statement.options },
          ...change
        }
      })
  }
  const option = (name: string, value: string) => {
    // Others may be empty on purpose, as in `value=""`.
    const { [name]: _, ...options } = props.statement.options
    update({ options: value === '' ? options : { ...props.statement.options, [name]: value } })
  }
  return (
    <div class="flex flex-col gap-2 border-t border-[var(--salp-border)] px-3 py-2.5">
      <div class="flex items-center gap-2">
        <code class="rounded bg-[var(--salp-state-selected)] px-1.5 py-0.5 font-mono text-xs">
          {`@${props.statement.name}`}
        </code>
        <span class="min-w-0 flex-1 truncate text-xs text-[var(--salp-text-muted)]">
          {props.descriptor?.detail ?? 'Transformer from a plugin'}
        </span>
        <Show when={!props.readOnly}>
          <ToolbarButton
            size="xs"
            icon="trash-2"
            label={`Remove @${props.statement.name}`}
            tooltip="Remove"
            onClick={() => props.onEdit({ kind: 'remove', index: props.index })}
          />
        </Show>
      </div>
      <Show when={props.descriptor?.argumentKind !== 'none' || props.statement.arguments.length}>
        <TagsInput
          size="sm"
          description={false}
          ariaLabel={props.descriptor?.argumentLabel || 'Arguments'}
          label={props.descriptor?.argumentLabel || 'Arguments'}
          value={props.statement.arguments}
          query={query()}
          onQueryChange={setQuery}
          disabled={props.readOnly}
          onValueChange={values =>
            update({
              arguments: values
                .map(value => value.trim())
                .filter(value => value || props.statement.arguments.includes(value))
            })
          }
          placeholder={
            props.descriptor?.argumentKind === 'path'
              ? 'Add a file, e.g. ./base.json'
              : 'Add a value'
          }
        />
      </Show>
      <div class="grid gap-2 sm:grid-cols-2">
        <For each={props.descriptor?.options ?? []} keyed={option => option.name}>
          {entry => (
            <Show
              when={entry().values.length}
              fallback={
                <TextOption
                  name={entry().name}
                  value={props.statement.options[entry().name] ?? ''}
                  readOnly={props.readOnly}
                  onCommit={value => option(entry().name, value)}
                />
              }
            >
              <Select
                size="sm"
                label={humanizeKey(entry().name)}
                ariaLabel={entry().name}
                value={props.statement.options[entry().name] || null}
                placeholder="Default"
                clearable
                options={entry()
                  .values.filter(Boolean)
                  .map(value => ({ label: value, value }))}
                disabled={props.readOnly}
                onValueChange={value => option(entry().name, value ?? '')}
              />
            </Show>
          )}
        </For>
      </div>
      <FormIssues issues={props.issues} readOnly={props.readOnly} />
    </div>
  )
}
function TextOption(props: {
  name: string
  value: string
  readOnly: boolean
  onCommit(value: string): void
}) {
  const [draft, setDraft] = createSignal('', { ownedWrite: true })
  useFormValue(() => props.value, setDraft)
  const commit = () => {
    if (!props.readOnly && draft() !== props.value) props.onCommit(draft())
  }
  return (
    <Input
      size="sm"
      label={humanizeKey(props.name)}
      ariaLabel={props.name}
      value={draft()}
      disabled={props.readOnly}
      placeholder="Default"
      onValueChange={setDraft}
      inputProps={{
        onBlur: commit,
        onKeyDown: event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          }
        }
      }}
    />
  )
}

import { createMemo, createSignal, For, Show } from 'solid-js'
import { Button, Input, Popover, Select } from '@salpland/ui'
import {
  emptyValueForType,
  humanizeKey,
  schemaValueTypes,
  starterValue,
  validateDynamicKey,
  type FormAddCandidate,
  type FormJsonType,
  type FormRow
} from '@salpland/editor-json-form'
import { escapePointerSegment } from '@salpland/json-source'
import { useFormContext } from './FormContext'

export function FormAddProperty(props: { row: FormRow; floating?: boolean }) {
  const ctx = useFormContext()
  const [open, setOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')
  const [type, setType] = createSignal<FormJsonType>('string')
  const dynamic = () => props.row.schema.dynamic
  const entrySchema = () => dynamic()?.schema ?? props.row.schema
  const suggestions = createMemo(() => [
    ...props.row.candidates,
    ...(dynamic()?.keySuggestions ?? [])
      .filter(
        name =>
          !props.row.existingKeys.includes(name) &&
          !props.row.candidates.some(candidate => candidate.name === name)
      )
      .map(name => ({ name, label: humanizeKey(name), description: null, schema: entrySchema() }))
  ])
  const matches = createMemo(() =>
    suggestions().filter(
      candidate =>
        !query().trim() ||
        `${candidate.name} ${candidate.label} ${candidate.description ?? ''}`
          .toLowerCase()
          .includes(query().trim().toLowerCase())
    )
  )
  const custom = () =>
    !!dynamic() &&
    !!query().trim() &&
    !suggestions().some(candidate => candidate.name === query().trim())
  const error = () =>
    dynamic() && query().trim()
      ? validateDynamicKey(query().trim(), dynamic()!, props.row.existingKeys)
      : null
  const add = (name: string, value: unknown) => {
    if (ctx.readOnly() || props.row.schema.readOnly) return
    const pointer = `${props.row.pointer}/${escapePointerSegment(name)}`
    ctx.edit({ kind: 'set', pointer, value })
    ctx.select(pointer)
    setOpen(false)
    setQuery('')
  }
  const addCandidate = (candidate: FormAddCandidate) =>
    add(candidate.name, starterValue(candidate.schema))
  const addCustom = () => {
    if (custom() && !error())
      add(
        query().trim(),
        schemaValueTypes(entrySchema()).length
          ? starterValue(entrySchema())
          : emptyValueForType(type())
      )
  }
  const submit = () => {
    if (custom()) return addCustom()
    const candidate = matches().find(item => item.name === query().trim()) ?? matches()[0]
    if (candidate) addCandidate(candidate)
  }
  // The most likely next properties are one click away; the menu holds the rest.
  const quick = createMemo(() =>
    props.floating || ctx.readOnly() || props.row.schema.readOnly
      ? []
      : props.row.candidates.slice(0, 3)
  )
  return (
    <span class="inline-flex min-w-0 flex-wrap items-center gap-1">
      <Popover
        open={open()}
        onOpenChange={setOpen}
        placement={props.floating ? 'top-end' : 'bottom-start'}
        ariaLabel={props.row.label}
        renderTrigger={attributes => (
          <Button
            {...attributes}
            size={props.floating ? 'lg' : 'xs'}
            icon="plus"
            label={props.row.label}
            variant={props.floating ? 'solid' : 'link'}
            class={props.floating ? undefined : 'text-2xs'}
            disabled={ctx.readOnly() || props.row.schema.readOnly}
          />
        )}
      >
        <div class="flex w-80 max-w-[90vw] flex-col gap-2 p-2">
          <Input
            size="sm"
            ariaLabel="Property name"
            placeholder={dynamic() ? 'Search or type a new name' : 'Search properties'}
            value={query()}
            onValueChange={setQuery}
            inputProps={{
              autofocus: true,
              onKeyDown: event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  submit()
                }
              }
            }}
          />
          <Show when={custom()}>
            <div class="flex flex-col gap-1.5 rounded-md border border-dashed border-[var(--salp-border)] p-2">
              <Show when={!schemaValueTypes(entrySchema()).length}>
                <Select
                  size="xs"
                  ariaLabel="Value type"
                  value={type()}
                  options={['string', 'number', 'boolean', 'object', 'array'].map(value => ({
                    value,
                    label: value
                  }))}
                  onValueChange={value => setType(value as FormJsonType)}
                />
              </Show>
              <Button size="xs" icon="plus" disabled={!!error()} onClick={addCustom}>
                {`Add “${query().trim()}”`}
              </Button>
              <Show when={error()}>
                <p role="alert" class="text-xs text-[var(--salp-danger)]">
                  {error()}
                </p>
              </Show>
            </div>
          </Show>
          <ul class="max-h-72 overflow-auto" aria-label="Available properties">
            <For each={matches().slice(0, 150)}>
              {candidate => (
                <li>
                  <Button
                    variant="ghost"
                    size="xs"
                    class="w-full justify-start whitespace-normal py-1.5"
                    onClick={() => addCandidate(candidate)}
                  >
                    <span class="flex flex-col items-start text-start">
                      <span>{candidate.label}</span>
                      <Show when={candidate.label !== candidate.name}>
                        <code class="text-3xs text-[var(--salp-text-muted)]">{candidate.name}</code>
                      </Show>
                      <Show when={candidate.description}>
                        <span class="line-clamp-2 text-2xs text-[var(--salp-text-muted)]">
                          {candidate.description}
                        </span>
                      </Show>
                    </span>
                  </Button>
                </li>
              )}
            </For>
          </ul>
          <Show when={matches().length > 150}>
            <p class="text-xs text-[var(--salp-text-muted)]">
              {`${matches().length - 150} more — keep typing to narrow the list.`}
            </p>
          </Show>
          <Show when={!matches().length && !custom()}>
            <p class="py-3 text-center text-xs text-[var(--salp-text-muted)]">
              No more properties to add here.
            </p>
          </Show>
        </div>
      </Popover>
      <For each={quick()}>
        {candidate => (
          <Button
            size="xs"
            variant="soft"
            class="h-5 text-2xs"
            icon="plus"
            aria-label={`Add ${candidate.label}`}
            onClick={() => addCandidate(candidate)}
          >
            {candidate.label}
          </Button>
        )}
      </For>
    </span>
  )
}

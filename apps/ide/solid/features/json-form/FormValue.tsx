import { createMemo, createSignal, Match, Show, Switch } from 'solid-js'
import { Input, Switch as Toggle, Textarea } from '@salpland/ui'
import type { FormRow } from '@salpland/editor-json-form'
import { FormChoice } from './FormChoice'
import { FormNumber } from './FormNumber'
import { FormVector } from './FormVector'
import { FormCode } from './FormCode'
import { FormColor } from './FormColor'
import { useFormContext } from './FormContext'
import { useObservedValue as useFormValue } from '../../utils/useObservedValue'

export function FormValue(props: { row: FormRow }) {
  const ctx = useFormContext()
  const readOnly = createMemo(() => ctx.readOnly() || props.row.schema.readOnly)
  const [draft, setDraft] = createSignal('', { ownedWrite: true })
  const [error, setError] = createSignal<string | null>(null)
  useFormValue(
    () => {
      const { value, widget } = props.row
      if (!['text', 'multiline', 'json'].includes(widget)) return ''
      return widget === 'json'
        ? (JSON.stringify(value, null, 2) ?? '')
        : value == null
          ? ''
          : String(value)
    },
    value => {
      setDraft(value)
      setError(null)
    }
  )
  const commit = (value: unknown) => {
    if (!readOnly() && value !== undefined && !Object.is(value, props.row.value))
      ctx.edit({ kind: 'set', pointer: props.row.pointer, value })
  }
  const commitDraft = () => {
    if (props.row.widget === 'json') {
      try {
        const value: unknown = JSON.parse(draft())
        setError(null)
        commit(value)
      } catch (cause) {
        setError(String(cause))
      }
    } else if (draft() !== props.row.value) commit(draft())
  }
  const key = (event: KeyboardEvent) => {
    if (
      event.key === 'Enter' &&
      (!['multiline', 'json'].includes(props.row.widget) || event.metaKey || event.ctrlKey)
    ) {
      event.preventDefault()
      commitDraft()
    }
  }
  return (
    <div class="min-w-0" data-row-control>
      <Switch>
        <Match when={props.row.widget === 'toggle'}>
          <Toggle
            checked={props.row.value === true}
            disabled={readOnly()}
            size="xs"
            ariaLabel={props.row.label}
            onCheckedChange={commit}
          />
        </Match>
        <Match when={props.row.widget === 'number' || props.row.widget === 'slider'}>
          <FormNumber row={props.row} readOnly={readOnly()} onCommit={commit} />
        </Match>
        <Match when={props.row.widget === 'choice'}>
          <FormChoice row={props.row} readOnly={readOnly()} onCommit={commit} />
        </Match>
        <Match when={props.row.widget === 'code'}>
          <FormCode row={props.row} readOnly={readOnly()} onCommit={commit} />
        </Match>
        <Match when={props.row.widget === 'vector'}>
          <FormVector row={props.row} readOnly={readOnly()} onCommit={commit} />
        </Match>
        <Match when={props.row.widget === 'color'}>
          <FormColor row={props.row} readOnly={readOnly()} onCommit={commit} />
        </Match>
        <Match when={props.row.widget === 'null'}>
          <span class="font-mono text-2xs text-[var(--salp-text-muted)]">null</span>
        </Match>
        <Match when={props.row.widget === 'multiline' || props.row.widget === 'json'}>
          <Textarea
            value={draft()}
            onValueChange={setDraft}
            disabled={readOnly()}
            ariaLabel={props.row.label}
            size="xs"
            rows={props.row.widget === 'json' ? 3 : 2}
            autoResize
            maxRows={12}
            error={error() ?? undefined}
            class={props.row.widget === 'json' ? 'font-mono' : undefined}
            inputProps={{ onBlur: commitDraft, onKeyDown: key }}
          />
        </Match>
        <Match when={true}>
          <Input
            value={draft()}
            onValueChange={setDraft}
            disabled={readOnly()}
            ariaLabel={props.row.label}
            size="xs"
            inputProps={{
              maxlength: props.row.schema.constraints.maxLength ?? undefined,
              onBlur: commitDraft,
              onKeyDown: key
            }}
          />
        </Match>
      </Switch>
      <Show when={error()}>
        <p role="alert" class="text-2xs text-[var(--salp-danger)]">
          {error()}
        </p>
      </Show>
    </div>
  )
}

import { createMemo, createSignal, onSettled, Show } from 'solid-js'
import { Button, Combobox } from '@salpland/ui'
import type { FormRow } from '@salpland/editor-json-form'
import type { JsonEditorValue } from '@salpland/ide-runtime/protocol'
import { formatPreview, parseTypedText } from '../../../app/features/json-form/jsonFormFormat'
import { useFormContext } from './FormContext'
import { useObservedValue as useFormValue } from '../../utils/useObservedValue'

const keyOf = (value: unknown) => JSON.stringify(value) ?? String(value)
export function FormChoice(props: {
  row: FormRow
  readOnly: boolean
  onCommit(value: unknown): void
}) {
  const ctx = useFormContext()
  let requestedValue: string | undefined
  useFormValue(
    () => keyOf(props.row.value),
    key => {
      requestedValue = key
    }
  )
  const [activated, setActivated] = createSignal(false)
  const [open, setOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')
  const [extra, setExtra] = createSignal<JsonEditorValue[]>([], { ownedWrite: true })
  const [loading, setLoading] = createSignal(false, { ownedWrite: true })
  const [hasMore, setHasMore] = createSignal(true, { ownedWrite: true })
  let request = 0,
    disposed = false
  useFormValue(
    () => props.row.pointer,
    () => {
      request++
      setExtra([])
      setLoading(false)
      setQuery('')
      setHasMore(true)
    }
  )
  onSettled(() => () => {
    disposed = true
    request++
  })
  const known = createMemo(() => [
    ...props.row.schema.options,
    ...props.row.schema.examples.map(value => ({ value, description: 'Example' })),
    ...extra()
  ])
  const options = createMemo(() => {
    const seen = new Set<string>()
    const values = known().flatMap(option => {
      const key = keyOf(option.value)
      if (seen.has(key)) return []
      seen.add(key)
      return [
        {
          value: key,
          label:
            ('label' in option && typeof option.label === 'string' ? option.label : '') ||
            formatPreview(option.value, 120),
          description: option.description ?? undefined
        }
      ]
    })
    if (props.row.value !== undefined && !seen.has(keyOf(props.row.value)))
      values.unshift({
        value: keyOf(props.row.value),
        label: formatPreview(props.row.value, 120),
        description: 'Current value'
      })
    return values
  })
  const currentLabel = () =>
    options().find(option => option.value === keyOf(props.row.value))?.label ??
    formatPreview(props.row.value, 120)
  const filtered = createMemo(() => {
    const text = query().trim().toLowerCase()
    const current = options()
      .find(option => option.value === keyOf(props.row.value))
      ?.label.toLowerCase()
    return !text || text === current
      ? options()
      : options().filter(option => option.label.toLowerCase().includes(text))
  })
  const load = async () => {
    if (!ctx.props.loadOptions || loading() || !hasMore()) return
    const id = ++request,
      pointer = props.row.pointer
    setLoading(true)
    try {
      const page = await ctx.props.loadOptions(
        pointer,
        known().map(option => option.value)
      )
      if (disposed || id !== request || props.row.pointer !== pointer) return
      const seen = new Set(known().map(option => keyOf(option.value)))
      const fresh = page.items.filter(option => {
        const key = keyOf(option.value)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      setHasMore(page.isIncomplete && fresh.length > 0)
      setExtra(previous => [...previous, ...fresh])
    } catch {
      if (!disposed && id === request) setHasMore(false)
    } finally {
      if (!disposed && id === request) setLoading(false)
    }
  }
  return (
    <Show
      when={activated()}
      fallback={
        <Button
          size="xs"
          variant="outline"
          class="w-full justify-start font-normal"
          trailingIcon="chevrons-up-down"
          aria-label={props.row.label}
          aria-haspopup="listbox"
          disabled={props.readOnly}
          onClick={() => {
            setActivated(true)
            setOpen(true)
          }}
        >
          <span class="truncate">{currentLabel() || 'Choose a value'}</span>
        </Button>
      }
    >
      <Combobox
        size="xs"
        class="w-full"
        ariaLabel={props.row.label}
        value={props.row.value === undefined ? null : keyOf(props.row.value)}
        query={query()}
        onQueryChange={setQuery}
        options={filtered()}
        filter="none"
        disabled={props.readOnly}
        loading={loading()}
        hasMore={!!ctx.props.loadOptions && hasMore()}
        onLoadMore={load}
        open={open()}
        inputRef={element =>
          queueMicrotask(() => {
            if (element.isConnected) element.focus({ preventScroll: true })
          })
        }
        onOpenChange={next => {
          setOpen(next)
          if (!next) setActivated(false)
          if (next && options().length < 50) void load()
        }}
        virtualization={{ rowHeight: 36 }}
        onValueChange={key => {
          if (props.readOnly || key === null || key === requestedValue) return
          requestedValue = key
          let value: unknown
          try {
            value = JSON.parse(key)
          } catch {
            value = key
          }
          props.onCommit(value)
        }}
        onCreate={
          props.row.schema.closed
            ? undefined
            : text => props.onCommit(parseTypedText(text, props.row.type ?? 'string') ?? text)
        }
      />
    </Show>
  )
}

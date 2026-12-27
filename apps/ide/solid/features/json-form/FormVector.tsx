import { createSignal, For } from 'solid-js'
import { Input } from '@salpland/ui'
import type { FormRow } from '@salpland/editor-json-form'
import { parseTypedText } from '../../../app/features/json-form/jsonFormFormat'
import { useObservedValue as useFormValue } from '../../utils/useObservedValue'

export function FormVector(props: {
  row: FormRow
  readOnly: boolean
  onCommit(value: number[]): void
}) {
  const [drafts, setDrafts] = createSignal<string[]>([], { ownedWrite: true })
  const values = () => (Array.isArray(props.row.value) ? (props.row.value as unknown[]) : [])
  const length = () =>
    Math.max(
      values().length,
      props.row.schema.constraints.minItems === props.row.schema.constraints.maxItems
        ? (props.row.schema.constraints.minItems ?? 0)
        : 0,
      1
    )
  const labels = () =>
    /version/i.test(props.row.key) && length() === 3
      ? ['Major', 'Minor', 'Patch']
      : ['X', 'Y', 'Z', 'W']
  useFormValue(
    () => {
      const current = values()
      return Array.from({ length: length() }, (_, index) =>
        typeof current[index] === 'number' ? String(current[index]) : ''
      )
    },
    next => {
      setDrafts(next)
    },
    (previous, next) =>
      previous.length === next.length && previous.every((value, index) => value === next[index])
  )
  const commit = () => {
    if (props.readOnly) return
    const next = drafts().map(value => parseTypedText(value, 'number'))
    if (
      next.some(value => value === undefined) ||
      (next.length === values().length && next.every((value, index) => value === values()[index]))
    )
      return
    props.onCommit(next as number[])
  }
  return (
    <div
      class="grid min-w-0 gap-1"
      style={{ 'grid-template-columns': `repeat(${length()},minmax(0,1fr))` }}
      role="group"
      aria-label={props.row.label}
    >
      <For each={Array.from({ length: length() }, (_, index) => index)}>
        {index => (
          <Input
            size="xs"
            ariaLabel={`${props.row.label} ${labels()[index] ?? index + 1}`}
            value={drafts()[index] ?? ''}
            disabled={props.readOnly}
            leading={
              <span class="text-3xs text-[var(--salp-text-muted)]">
                {labels()[index] ?? index + 1}
              </span>
            }
            onValueChange={value =>
              setDrafts(previous => previous.map((old, offset) => (offset === index ? value : old)))
            }
            inputProps={{
              inputmode: 'decimal',
              onBlur: commit,
              onKeyDown: event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commit()
                }
              }
            }}
          />
        )}
      </For>
    </div>
  )
}

import { createSignal, onSettled, Show } from 'solid-js'
import { Input, Slider, NumberScrubHandle } from '@salpland/ui'
import type { FormRow } from '@salpland/editor-json-form'
import { evaluateNumberExpression } from '@salpland/editor-model'
import { useFormContext } from './FormContext'
import { useObservedValue as useFormValue } from '../../utils/useObservedValue'
import { studioPrecision } from '../../../app/utils/studioInteractions'

export function FormNumber(props: {
  row: FormRow
  readOnly: boolean
  onCommit(value: number): void
}) {
  const ctx = useFormContext()
  const [draft, setDraft] = createSignal('', { ownedWrite: true })
  const [invalid, setInvalid] = createSignal(false, { ownedWrite: true })
  const constraints = () => props.row.schema.constraints
  const integer = () =>
    props.row.type === 'integer' ||
    (props.row.schema.types.includes('integer') && !props.row.schema.types.includes('number'))
  const min = () => constraints().minimum ?? constraints().exclusiveMinimum
  const max = () => constraints().maximum ?? constraints().exclusiveMaximum
  const current = () => (typeof props.row.value === 'number' ? props.row.value : (min() ?? 0))
  const step = () =>
    constraints().multipleOf ??
    (integer()
      ? 1
      : min() !== undefined && max() !== undefined
        ? max()! - min()! <= 1
          ? 0.01
          : max()! - min()! <= 10
            ? 0.1
            : 1
        : 0.1)
  useFormValue(current, value => {
    setDraft(String(value))
    setInvalid(false)
  })
  const normalize = (value: number) =>
    Math.min(max() ?? Infinity, Math.max(min() ?? -Infinity, integer() ? Math.round(value) : value))
  const commit = (value: number) => {
    if (props.readOnly || !Number.isFinite(value)) return
    const next = normalize(value)
    if (next !== props.row.value) props.onCommit(next)
  }
  const commitDraft = (text: string) => {
    if (props.readOnly) return false
    const value = evaluateNumberExpression(text)
    setInvalid(value === null)
    if (value === null) return false
    setDraft(String(normalize(value)))
    commit(value)
    return true
  }
  let sliding = false,
    skipBlur = false
  const blur = (input: HTMLInputElement) => {
    skipBlur = true
    try {
      input.blur()
    } finally {
      skipBlur = false
    }
  }
  const endSlider = () => {
    if (sliding) {
      sliding = false
      ctx.props.onGesture?.('end')
    }
  }
  onSettled(() => () => {
    endSlider()
  })
  return (
    <div class="flex min-w-0 items-center gap-2">
      <Show when={props.row.widget === 'slider'}>
        <Slider
          size="xs"
          class="min-w-16 flex-1"
          ariaLabel={`${props.row.label} slider`}
          value={current()}
          min={min()}
          max={max()}
          step={step()}
          disabled={props.readOnly}
          onValueChange={value => {
            if (!sliding) {
              sliding = true
              ctx.props.onGesture?.('start')
            }
            commit(value)
          }}
          onValueCommit={endSlider}
        />
      </Show>
      <Input
        size="xs"
        class={props.row.widget === 'slider' ? 'w-24 shrink-0' : 'w-full max-w-48'}
        ariaLabel={props.row.label}
        value={draft()}
        onValueChange={value => {
          setDraft(value)
          setInvalid(false)
        }}
        invalid={invalid()}
        disabled={props.readOnly}
        trailing={
          <NumberScrubHandle
            label={`Scrub ${props.row.label}`}
            value={current()}
            step={step()}
            min={min()}
            max={max()}
            disabled={props.readOnly}
            onValueChange={commit}
            onScrubStart={() => ctx.props.onGesture?.('start')}
            onScrubEnd={() => ctx.props.onGesture?.('end')}
          />
        }
        inputProps={{
          inputmode: 'decimal',
          onBlur: event => {
            const text = event.currentTarget.value
            if (!skipBlur && text !== String(current())) commitDraft(text)
          },
          onKeyDown: event => {
            if (props.readOnly) return
            if (event.key === 'Enter') {
              event.preventDefault()
              if (commitDraft(event.currentTarget.value)) blur(event.currentTarget)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setDraft(String(current()))
              setInvalid(false)
              blur(event.currentTarget)
            } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              event.preventDefault()
              const base = evaluateNumberExpression(event.currentTarget.value) ?? current()
              const delta = step() * studioPrecision(event) * (event.key === 'ArrowUp' ? 1 : -1)
              const next = normalize(Number((base + delta).toFixed(6)))
              setDraft(String(next))
              setInvalid(false)
              commit(next)
            }
          }
        }}
      />
    </div>
  )
}

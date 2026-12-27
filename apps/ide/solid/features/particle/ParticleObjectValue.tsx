import { Alert } from '@salpland/ui'
import { Show, createMemo, createSignal } from 'solid-js'
import { applyFormEditToValue, inferFormSchema } from '@salpland/editor-json-form'
import type { CodeMirrorRuntimeInput } from '../../../app/workbench/codemirror/runtime/types'
import { EmbeddedCodeField } from '../../editor/EmbeddedCodeField'
import { SolidJsonForm } from '../json-form/SolidJsonForm'

export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
export type ValueProps = {
  value: unknown
  label: string
  identity: string
  readOnly?: boolean
  filePath?: string
  codeOptions?: () => Partial<CodeMirrorRuntimeInput>
  onChange(value: unknown): void
  onGestureStart?(): void
  onGestureEnd?(): void
}

/**
 * Generic structured values use the shared JSON form. Edits apply relative to
 * the authored value, so unknown fields, siblings and JSON types survive.
 */
export function ParticleObjectValue(props: ValueProps) {
  const [error, setError] = createSignal<string | null>(null)
  const schema = createMemo(() => inferFormSchema(props.value))
  const scalar = () => props.value === null || typeof props.value !== 'object'
  return (
    <div class="space-y-1.5">
      <SolidJsonForm
        class="-mx-2"
        schema={schema()}
        value={props.value}
        rootLabel={scalar() ? props.label : undefined}
        readOnly={props.readOnly}
        documentKey={props.identity}
        filePath={props.filePath}
        defaultExpandDepth={3}
        codeOptions={(_pointer, language) => ({
          ...props.codeOptions?.(),
          modelValue: '',
          language
        })}
        onGesture={phase => (phase === 'start' ? props.onGestureStart?.() : props.onGestureEnd?.())}
        onEdit={edit => {
          if (props.readOnly) return
          const next = applyFormEditToValue(props.value, edit)
          if (next !== null) props.onChange(next)
        }}
      />
      <details class="text-xs">
        <summary class="cursor-pointer text-[var(--salp-text-muted)]">Structured JSON</summary>
        <EmbeddedCodeField
          label={`Edit ${props.label} JSON`}
          value={JSON.stringify(props.value ?? null, null, 2)}
          identity={`${props.identity}:json`}
          filePath={props.filePath}
          language="json"
          readOnly={props.readOnly}
          codeOptions={props.codeOptions}
          onCommit={value => {
            try {
              props.onChange(JSON.parse(value))
              setError(null)
            } catch (cause) {
              setError(String(cause))
            }
          }}
        />
        <Show when={error()}>
          <Alert tone="danger" title="Invalid JSON" description={error() ?? ''} />
        </Show>
      </details>
    </div>
  )
}

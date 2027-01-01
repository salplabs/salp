import { Alert } from '@salplabs/ui'
import { Show, createSignal } from 'solid-js'
import type { CodeEditorInput } from '../../../workbench/codeEditor/types'
import { EmbeddedCodeField } from '../../../../solid/editor/EmbeddedCodeField'
import { JsonValueForm } from '../../json-form/ui/JsonValueForm'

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
  codeOptions?: () => Partial<CodeEditorInput>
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
  return (
    <div class="space-y-1.5">
      <JsonValueForm
        value={props.value}
        label={props.label}
        identity={props.identity}
        readOnly={props.readOnly}
        filePath={props.filePath}
        codeOptions={props.codeOptions}
        onChange={value => props.onChange(value)}
        onGestureStart={() => props.onGestureStart?.()}
        onGestureEnd={() => props.onGestureEnd?.()}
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

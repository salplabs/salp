import { NumberScrubHandle } from '@salplabs/ui'
import { Show } from 'solid-js'
import { studioLiteralNumber } from '~/workbench/studio/studioInteractions'
import { EmbeddedCodeField } from '~/workbench/codeEditor/ui/EmbeddedCodeField'
import type { ValueProps } from './ParticleObjectValue'

const AXIS_COLORS: Record<string, string> = {
  X: 'var(--salp-danger)',
  Y: 'var(--salp-success)',
  Z: 'var(--salp-info)',
  R: 'var(--salp-danger)',
  G: 'var(--salp-success)',
  B: 'var(--salp-info)'
}

export function ParticleExpression(props: ValueProps & { axis?: string }) {
  const number = () => studioLiteralNumber(props.value)
  const commit = (value: string) =>
    props.onChange(
      typeof props.value === 'number' && studioLiteralNumber(value) !== null ? Number(value) : value
    )
  return (
    <div class="flex min-w-0 items-center gap-1">
      <Show when={props.axis}>
        {axis => (
          <span
            class="w-2.5 shrink-0 text-center font-mono text-3xs font-semibold"
            style={{ color: AXIS_COLORS[axis()] ?? 'var(--salp-text-muted)' }}
            aria-hidden="true"
          >
            {axis()}
          </span>
        )}
      </Show>
      <NumberScrubHandle
        label={`Adjust ${props.label}`}
        value={number() ?? 0}
        step={0.1}
        disabled={props.readOnly || number() === null}
        onScrubStart={props.onGestureStart}
        onScrubEnd={() => props.onGestureEnd?.()}
        onValueChange={value =>
          props.onChange(typeof props.value === 'number' ? value : String(value))
        }
      />
      <div class="min-w-0 flex-1">
        <EmbeddedCodeField
          label={props.label}
          value={String(props.value ?? '')}
          identity={props.identity}
          filePath={props.filePath}
          language="molang"
          readOnly={props.readOnly}
          codeOptions={props.codeOptions}
          onCommit={commit}
        />
      </div>
    </div>
  )
}

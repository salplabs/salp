import { Button, InspectorSection, NumberScrubField, Select, ToolbarButton } from '@salpland/ui'
import { For, Show } from 'solid-js'
import { PARTICLE_EVENT_TYPES } from '../../../app/features/particle/particleStudioData'
import { ParticleExpression } from './ParticleExpression'
import { ParticleObjectValue, object, type ValueProps } from './ParticleObjectValue'

const defaults: Record<string, unknown> = {
  expression: '',
  pre_effect_expression: '',
  particle_effect: { effect: '', type: 'emitter', pre_effect_expression: '' },
  sound_effect: { event_name: '', volume: '1', pitch: '1' },
  sequence: [],
  randomize: [],
  log: ''
}
export function ParticleEventValue(props: ValueProps) {
  const record = () => object(props.value),
    type = () => PARTICLE_EVENT_TYPES.find(entry => entry.value in record())?.value ?? 'expression',
    payload = () => record()[type()]
  const update = (value: unknown) => props.onChange({ ...record(), [type()]: value })
  return (
    <div class="space-y-2">
      <Select
        label="Event action"
        value={type()}
        options={PARTICLE_EVENT_TYPES}
        disabled={props.readOnly}
        onValueChange={value => {
          if (!value) return
          const extras = Object.fromEntries(
            Object.entries(record()).filter(([key]) => !(key in defaults))
          )
          props.onChange({ ...extras, [value]: structuredClone(defaults[value]) })
        }}
      />
      <Show
        when={type() === 'sequence' || type() === 'randomize'}
        fallback={
          <Show
            when={type() === 'expression' || type() === 'pre_effect_expression'}
            fallback={
              <ParticleObjectValue
                {...props}
                label={`${type()} settings`}
                value={payload()}
                onChange={update}
              />
            }
          >
            <ParticleExpression {...props} value={payload()} onChange={update} />
          </Show>
        }
      >
        <For each={Array.isArray(payload()) ? (payload() as unknown[]) : []} keyed={false}>
          {(entry, index) => (
            <InspectorSection
              label={`${type() === 'randomize' ? 'Random action' : 'Step'} ${index + 1}`}
              revealActions
              actions={
                <ToolbarButton
                  label="Remove event step"
                  tooltip="Remove step"
                  icon="x"
                  size="xs"
                  disabled={props.readOnly}
                  onClick={() =>
                    update((payload() as unknown[]).filter((_value, at) => at !== index))
                  }
                />
              }
            >
              <Show when={type() === 'randomize'}>
                <NumberScrubField
                  label="Weight"
                  value={Number(object(entry()).weight ?? 1)}
                  min={0}
                  size="sm"
                  disabled={props.readOnly}
                  onScrubStart={props.onGestureStart}
                  onScrubEnd={props.onGestureEnd}
                  onValueChange={value =>
                    update(
                      (payload() as unknown[]).map((part, at) =>
                        at === index ? { ...object(part), weight: value } : part
                      )
                    )
                  }
                />
              </Show>
              <ParticleEventValue
                {...props}
                identity={`${props.identity}/${index}`}
                value={entry()}
                onChange={value =>
                  update((payload() as unknown[]).map((part, at) => (at === index ? value : part)))
                }
              />
            </InspectorSection>
          )}
        </For>
        <Button
          label="Add event step"
          size="xs"
          disabled={props.readOnly}
          onClick={() =>
            update([
              ...(Array.isArray(payload()) ? (payload() as unknown[]) : []),
              { expression: '' }
            ])
          }
        />
      </Show>
    </div>
  )
}

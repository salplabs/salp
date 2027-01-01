import { createSignal, Match, onSettled, Switch as SwitchCase, untrack } from 'solid-js'
import { ColorField, Combobox, Input, NumberField, Switch, type SelectOption } from '@salplabs/ui'
import type { FeatureSettingDefinition, FeatureSettingValue } from '~/project/featurePlanning'
import type { FeatureResourceOption } from '../featureStudioContracts'

type SettingControlProps = {
  definition: FeatureSettingDefinition
  /** Names the control, such as `Health in minecraft:pig_baby`. */
  label: string
  value: FeatureSettingValue
  error?: string
  disabled: boolean
  resources?: (fileType: string, signal: AbortSignal) => Promise<FeatureResourceOption[]>
  onChange(value: FeatureSettingValue): void
}

/** The one control a setting type takes: number, switch, color, resource picker or text. */
export function SettingControl(props: SettingControlProps) {
  const definition = () => props.definition
  return (
    <SwitchCase>
      <Match when={definition().type === 'number'}>
        <NumberField
          class="w-36"
          size="sm"
          ariaLabel={props.label}
          value={typeof props.value === 'number' ? props.value : null}
          min={definition().min}
          max={definition().max}
          step={definition().step}
          invalid={!!props.error}
          disabled={props.disabled}
          trailing={
            definition().unit ? (
              <span class="text-xs text-[var(--salp-text-muted)]">{definition().unit}</span>
            ) : undefined
          }
          onValueChange={next => {
            if (next !== null) props.onChange(next)
          }}
        />
      </Match>
      <Match when={definition().type === 'boolean'}>
        <Switch
          ariaLabel={props.label}
          checked={props.value === true}
          disabled={props.disabled}
          onCheckedChange={props.onChange}
        />
      </Match>
      <Match when={definition().type === 'color'}>
        <ColorField
          class="w-36"
          size="sm"
          ariaLabel={props.label}
          value={String(props.value)}
          invalid={!!props.error}
          disabled={props.disabled}
          onValueChange={props.onChange}
        />
      </Match>
      <Match when={definition().type === 'resource' && definition().resource}>
        <ResourcePicker {...props} fileType={definition().resource!.fileType} />
      </Match>
      <Match when={true}>
        <Input
          class="w-56"
          size="sm"
          ariaLabel={props.label}
          value={String(props.value)}
          invalid={!!props.error}
          disabled={props.disabled}
          onValueChange={props.onChange}
        />
      </Match>
    </SwitchCase>
  )
}

/** Project and Minecraft files of the setting's type; any other pack path can be typed. */
function ResourcePicker(props: SettingControlProps & { fileType: string }) {
  const [options, setOptions] = createSignal<SelectOption[]>([])
  const [loading, setLoading] = createSignal(untrack(() => !!props.resources))
  const [query, setQuery] = createSignal(untrack(() => String(props.value)))
  onSettled(() => {
    if (!props.resources) return
    const controller = new AbortController()
    props.resources(props.fileType, controller.signal).then(
      found => {
        if (controller.signal.aborted) return
        setOptions(
          found.map(option => ({
            value: option.value,
            label: option.value,
            meta: option.source === 'project' ? 'Project' : 'Minecraft'
          }))
        )
        setLoading(false)
      },
      () => {
        if (!controller.signal.aborted) setLoading(false)
      }
    )
    return () => controller.abort()
  })
  // The current value stays choosable even when no listed file has it.
  const shown = () => {
    const value = String(props.value)
    return !value || options().some(option => option.value === value)
      ? options()
      : [{ value, label: value }, ...options()]
  }
  return (
    <Combobox
      class="w-full min-w-0 @lg/main:w-80"
      size="sm"
      ariaLabel={props.label}
      placeholder="Choose or type a pack path"
      options={shown()}
      value={String(props.value) || null}
      query={query()}
      onQueryChange={setQuery}
      onValueChange={value => {
        if (value !== null) props.onChange(value)
      }}
      onCreate={value => props.onChange(value.trim())}
      createLabel={value => `Use “${value.trim()}”`}
      loading={loading()}
      loadingLabel="Finding files…"
      emptyLabel="No files of this type"
      invalid={!!props.error}
      disabled={props.disabled}
      virtualization={{ rowHeight: 32, maxHeight: 320 }}
    />
  )
}

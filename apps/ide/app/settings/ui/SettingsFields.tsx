import { untrack, createUniqueId, Match, Show, Switch as Branch } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Input, NumberField, SegmentedControl, Select, SettingRow, Switch } from '@salplabs/ui'
import type { SettingsField } from '../fields'
import { isModified } from '../settingsIndex'

type FieldRowProps = {
  field: SettingsField
  onChange(id: string, value: SettingsField['value'] | null): void
  onReset?(id: string): void
  query?: string
  breadcrumb?: JSX.Element
  highlighted?: boolean
}

/** Short exclusive choices read best as a segmented control; longer lists use a picker. */
const segmented = (field: SettingsField) =>
  (field.options?.length ?? 0) > 1 &&
  field.options!.length <= 3 &&
  field.options!.every(option => option.label.length <= 12)

/** One preference row with the control that suits its kind. */
export function SettingFieldRow(props: FieldRowProps) {
  const controlId = `setting-${untrack(() => props.field.id)}-${createUniqueId()}`
  const change = (value: SettingsField['value'] | null) => props.onChange(props.field.id, value)
  return (
    <SettingRow
      data-setting={props.field.id}
      label={props.field.label}
      description={props.field.description}
      error={props.field.error}
      query={props.query}
      breadcrumb={props.breadcrumb}
      highlighted={props.highlighted}
      controlId={props.field.kind === 'select' && segmented(props.field) ? undefined : controlId}
      modified={isModified(props.field)}
      onReset={props.onReset ? () => props.onReset!(props.field.id) : undefined}
    >
      <Branch
        fallback={
          <Input
            id={controlId}
            value={String(props.field.value)}
            placeholder={props.field.placeholder}
            type={props.field.kind === 'secret' ? 'password' : 'text'}
            onValueChange={change}
            class="w-full sm:w-64"
          />
        }
      >
        <Match when={props.field.kind === 'boolean'}>
          <Switch id={controlId} checked={Boolean(props.field.value)} onCheckedChange={change} />
        </Match>
        <Match when={props.field.kind === 'number'}>
          <div class="flex items-center gap-2">
            <NumberField
              id={controlId}
              value={Number(props.field.value)}
              min={props.field.min}
              max={props.field.max}
              onValueChange={change}
              class="w-28"
            />
            <Show when={props.field.unit}>
              <span class="text-xs text-[var(--salp-text-muted)]">{props.field.unit}</span>
            </Show>
          </div>
        </Match>
        <Match when={props.field.kind === 'select' && segmented(props.field)}>
          <SegmentedControl
            disabled={props.field.disabled}
            label={props.field.label}
            value={String(props.field.value)}
            options={props.field.options ?? []}
            onValueChange={change}
          />
        </Match>
        <Match when={props.field.kind === 'select'}>
          <Select
            disabled={props.field.disabled}
            id={controlId}
            ariaLabel={props.field.label}
            value={String(props.field.value)}
            options={[...(props.field.options ?? [])]}
            onValueChange={value => value !== null && change(value)}
            class="w-full sm:w-56"
          />
        </Match>
      </Branch>
    </SettingRow>
  )
}

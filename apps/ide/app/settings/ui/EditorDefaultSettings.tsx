import { ChoiceCards, Icon, Select, SettingRow } from '@salplabs/ui'
import { EDITOR_WORKFLOWS } from '~/files/editorDefaults'
import type { EditorDefaultRow } from '../fields'

/** Visual, Hybrid, Code or Custom as large cards. */
export function WorkflowPicker(props: { value: string; onChange(value: string): void }) {
  return (
    <ChoiceCards
      ariaLabel="How you work"
      columns={2}
      value={props.value}
      options={EDITOR_WORKFLOWS}
      onValueChange={props.onChange}
      class="w-full"
    />
  )
}

/** One file type with the editor that opens it by default. */
export function EditorDefaultSettingRow(props: {
  row: EditorDefaultRow
  onChange(category: string, editor: string): void
  query?: string
  highlighted?: boolean
  breadcrumb?: string
}) {
  return (
    <SettingRow
      data-setting={`editor-default-${props.row.id}`}
      label={props.row.label}
      query={props.query}
      highlighted={props.highlighted}
      breadcrumb={props.breadcrumb ? <span>{props.breadcrumb}</span> : undefined}
    >
      <Select
        ariaLabel={`Default editor for ${props.row.label}`}
        class="w-full sm:w-56"
        value={props.row.value}
        options={props.row.options.map(option => ({
          value: option.value,
          label: option.label,
          icon: <Icon name={option.icon ?? 'file'} />
        }))}
        leading={
          <Icon
            name={
              props.row.options.find(option => option.value === props.row.value)?.icon ?? 'file'
            }
          />
        }
        onValueChange={value =>
          value && value !== props.row.value && props.onChange(props.row.id, value)
        }
      />
    </SettingRow>
  )
}

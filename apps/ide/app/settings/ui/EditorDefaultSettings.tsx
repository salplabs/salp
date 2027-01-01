import { editorCatalog } from '~/workbench/editor/editorCatalog'
import { createMemo, For } from 'solid-js'
import { ChoiceCards, Icon, Select, SettingRow } from '@salplabs/ui'
import { EDITOR_WORKFLOWS, presetEditor, type EditorWorkflow } from '~/files/editorDefaults'
import type { EditorDefaultRow } from '../fields'

/** Visual, Hybrid, Code or Custom as large cards. */
export function WorkflowPicker(props: {
  value: string
  onChange(value: string): void
  columns?: 2 | 4
}) {
  return (
    <ChoiceCards
      ariaLabel="How you work"
      columns={props.columns ?? 2}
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

const PREVIEW = ['geometry', 'particle', 'entity', 'item', 'json']

/** What a workflow opens for a few common file types, before the user commits to it. */
export function WorkflowPreview(props: { workflow: string; rows: readonly EditorDefaultRow[] }) {
  const items = createMemo(() =>
    PREVIEW.flatMap(id => {
      const entry = editorCatalog().categories.find(category => category.id === id)
      const row = props.rows.find(candidate => candidate.id === id)
      if (!entry || !row) return []
      const value =
        props.workflow === 'custom'
          ? row.value
          : presetEditor(entry, props.workflow as EditorWorkflow)
      const option = row.options.find(candidate => candidate.value === value)
      return [
        {
          id,
          label: row.label,
          icon: row.icon,
          editor: option?.label ?? 'Text Editor',
          editorIcon: option?.icon ?? 'file-code'
        }
      ]
    })
  )
  return (
    <ul class="grid gap-1.5 sm:grid-cols-2" aria-label="What opens by default">
      <For each={items()}>
        {item => (
          <li class="flex min-w-0 items-center gap-2 rounded-lg bg-[var(--salp-surface-muted)] px-2.5 py-1.5 text-xs">
            <Icon name={item.icon} size={14} class="text-[var(--salp-text-dimmed)]" />
            <span class="min-w-0 truncate text-[var(--salp-text-muted)]">{item.label}</span>
            <Icon name="arrow-right" size={12} class="text-[var(--salp-text-dimmed)]" />
            <Icon name={item.editorIcon} size={14} class="text-[var(--salp-accent)]" />
            <span class="truncate font-medium text-[var(--salp-text-highlighted)]">
              {item.editor}
            </span>
          </li>
        )}
      </For>
    </ul>
  )
}

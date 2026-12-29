import { createMemo, Show } from 'solid-js'
import { TreeActionButton, TreeRow } from '@salpland/ui'
import type { ExplorerOpenEditorRow } from './contracts'
import type { SolidExplorerProps } from './types'
import { parentPath } from './explorerMenus'

export function OpenEditorRow(
  props: SolidExplorerProps & {
    row: Extract<ExplorerOpenEditorRow, { type: 'editor' }>
    selected: boolean
    focused: boolean
  }
) {
  const appearance = createMemo(() => props.state.resolveIcon(props.row.path, 'file'))
  return (
    <TreeRow
      label={props.row.title}
      aria-description={props.row.path}
      description={parentPath(props.row.path)}
      flat
      depth={props.row.grouped ? 1 : 0}
      icon={appearance().icon}
      iconColor={appearance().color}
      preview={props.row.preview}
      active={props.row.active}
      selected={props.selected}
      focused={props.focused}
      actions={
        <TreeActionButton
          icon="x"
          label={`Close ${props.row.title}${props.row.dirty ? ' (unsaved changes)' : ''}`}
          size="xs"
          variant="ghost"
          placeholder={
            <Show when={props.row.dirty}>
              <span
                aria-label="Unsaved changes"
                class="size-2 rounded-full bg-[var(--salp-text-highlighted)]"
              />
            </Show>
          }
          onClick={event => {
            event.stopPropagation()
            props.commands.closeExplorerEditors([props.row.key])
          }}
        />
      }
    />
  )
}

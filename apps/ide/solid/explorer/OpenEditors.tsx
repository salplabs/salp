import { createMemo, createSignal, Show } from 'solid-js'
import {
  SidebarSection,
  Tree,
  TreeActionButton,
  TreeContextMenu,
  TreeRow,
  type MenuItem,
  type TreeHandle
} from '@salpland/ui'
import { parentPath } from '../../app/utils/fileTree'
import { shallowEqual } from '../../app/utils/shallowEqual'
import type { Explorer, OpenEditorRow } from '../runtime/explorer'

export function OpenEditors(props: { explorer: Explorer }) {
  const editors = () => props.explorer.openEditors
  const [groups, setGroups] = createSignal<MenuItem[][]>([])
  let tree: TreeHandle<unknown> | undefined
  return (
    <SidebarSection
      id="open-editors"
      title="Open Editors"
      icon="layers"
      count={editors().dirtyCount()}
      countLabel={editors().dirtyCount() ? 'unsaved' : undefined}
      defaultOpen={false}
      fit
      actions={[
        {
          id: 'close-all',
          icon: 'copy-x',
          label: 'Close All Editors',
          disabled: !editors().rows().length,
          run: () => editors().close(editors().rows())
        }
      ]}
    >
      <div class="flex max-h-56 min-h-0 flex-col">
        <TreeContextMenu
          groups={groups()}
          ariaLabel="Open editor actions"
          returnFocus={() => tree?.element}
        >
          <Tree
            ref={api => {
              tree = api
            }}
            items={editors().rows()}
            itemKey={row => row.key}
            label="Open editors"
            multiselect
            focused={editors().focused()}
            selection={editors().selection()}
            onFocusedChange={key => editors().setFocused(key)}
            onSelectionChange={keys => editors().setSelection(keys)}
            isSelectable={row => row.type === 'editor'}
            typeAheadLabel={row => (row.type === 'editor' ? row.title : row.label)}
            onOpen={row => editors().open(row)}
            onKeyDown={(event, row, selected) => {
              if ((event.key !== 'Delete' && event.key !== 'Backspace') || !row) return
              event.preventDefault()
              editors().close(selected.includes(row) ? selected : [row])
            }}
            onContextMenu={(event, row, selected) => {
              const menu = editors().menu(row, selected)
              setGroups(menu)
              if (!menu.length) event.stopPropagation()
            }}
            renderRow={context => (
              <Show
                when={context.item.type === 'editor'}
                fallback={
                  <div class="flex h-full items-center px-3 text-2xs font-semibold text-[var(--salp-text-muted)]">
                    {context.item.type === 'group' ? context.item.label : ''}
                  </div>
                }
              >
                <EditorRow
                  explorer={props.explorer}
                  row={context.item as Extract<OpenEditorRow, { type: 'editor' }>}
                  selected={context.selected}
                  focused={context.focused}
                />
              </Show>
            )}
          />
        </TreeContextMenu>
        <Show when={!editors().rows().length}>
          <p class="px-4 py-2 text-xs text-[var(--salp-text-muted)]">No open editors</p>
        </Show>
      </div>
    </SidebarSection>
  )
}

function EditorRow(props: {
  explorer: Explorer
  row: Extract<OpenEditorRow, { type: 'editor' }>
  selected: boolean
  focused: boolean
}) {
  const icon = createMemo(() => props.explorer.resolveIcon(props.row.path, 'file'), {
    equals: shallowEqual
  })
  return (
    <TreeRow
      label={props.row.title}
      aria-description={props.row.path}
      description={parentPath(props.row.path)}
      flat
      depth={props.row.grouped ? 1 : 0}
      icon={icon().icon}
      iconColor={icon().color}
      preview={props.row.preview}
      active={props.row.active}
      selected={
        props.selected || (props.row.active && !props.explorer.openEditors.selection().length)
      }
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
            props.explorer.openEditors.close([props.row])
          }}
        />
      }
    />
  )
}

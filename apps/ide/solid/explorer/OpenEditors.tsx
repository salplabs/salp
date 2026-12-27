import { createEffect, createMemo, createSignal, Show } from 'solid-js'
import {
  SidebarSection as ExplorerSection,
  Tree,
  TreeContextMenu,
  type MenuItem,
  type TreeHandle
} from '@salpland/ui'
import type { ExplorerOpenEditorRow } from './contracts'
import { EMPTY_KEYS, type SolidExplorerProps } from './types'
import { menuItems } from './explorerMenus'
import { OpenEditorRow } from './OpenEditorRow'

export function OpenEditors(props: SolidExplorerProps) {
  const [focused, setFocused] = createSignal<string | null>(null)
  const [selection, setSelection] = createSignal<readonly string[]>(EMPTY_KEYS)
  const [groups, setGroups] = createSignal<MenuItem[][]>([])
  let tree: TreeHandle<unknown> | undefined
  const editorKeys = () =>
    props.state.openEditors.rows.filter(row => row.type === 'editor').map(row => row.key)
  const revision = createMemo(() => props.state.revision)
  createEffect(revision, () => {
    setFocused(null)
    setSelection(EMPTY_KEYS)
  })
  return (
    <ExplorerSection
      id="open-editors"
      title="Open Editors"
      icon="layers"
      count={props.state.openEditors.dirtyCount}
      countLabel={props.state.openEditors.dirtyCount ? 'unsaved' : undefined}
      defaultOpen={false}
      fit
      actions={[
        {
          id: 'close-all',
          icon: 'copy-x',
          label: 'Close All Editors',
          disabled: !editorKeys().length,
          run: () => props.commands.closeExplorerEditors(editorKeys())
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
            items={props.state.openEditors.rows}
            itemKey={row => row.key}
            label="Open editors"
            multiselect
            focused={focused()}
            selection={selection()}
            onFocusedChange={setFocused}
            onSelectionChange={setSelection}
            isSelectable={row => row.type === 'editor'}
            typeAheadLabel={row => (row.type === 'editor' ? row.title : row.label)}
            onOpen={row => {
              if (row.type === 'editor') props.commands.openExplorerEditor(row.key)
            }}
            onKeyDown={(event, row, selected) => {
              if ((event.key === 'Delete' || event.key === 'Backspace') && row) {
                event.preventDefault()
                const targets =
                  row.type === 'group'
                    ? props.state.openEditors.rows.filter(
                        candidate =>
                          candidate.type === 'editor' && candidate.groupId === row.groupId
                      )
                    : selected.some(candidate => candidate.key === row.key)
                      ? selected
                      : [row]
                props.commands.closeExplorerEditors(
                  targets
                    .filter(candidate => candidate.type === 'editor')
                    .map(candidate => candidate.key)
                )
              }
            }}
            onContextMenu={(event, row, selected) => {
              const prepared = props.commands.prepareOpenEditorsMenu(
                row?.key ?? null,
                selected.map(item => item.key)
              )
              setGroups(menuItems(prepared, props.commands))
              if (!prepared.length) event.stopPropagation()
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
                <OpenEditorRow
                  row={context.item as Extract<ExplorerOpenEditorRow, { type: 'editor' }>}
                  state={props.state}
                  commands={props.commands}
                  selected={
                    context.selected ||
                    (context.item.type === 'editor' && context.item.active && !selection().length)
                  }
                  focused={context.focused}
                />
              </Show>
            )}
          />
        </TreeContextMenu>
        <Show when={!props.state.openEditors.rows.length}>
          <p class="px-4 py-2 text-xs text-[var(--salp-text-muted)]">No open editors</p>
        </Show>
      </div>
    </ExplorerSection>
  )
}

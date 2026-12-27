import { createSignal, Show } from 'solid-js'
import {
  TreeActionButton,
  SidebarSection as ExplorerSection,
  Spinner,
  Tree,
  TreeContextMenu,
  TreeRow,
  type MenuItem,
  type TreeHandle
} from '@salpland/ui'
import { EMPTY_KEYS, type SolidExplorerProps } from './types'
import { menuItems, showRowMenu } from './explorerMenus'

export function SavedGroups(props: SolidExplorerProps) {
  const [focused, setFocused] = createSignal<string | null>(null)
  const [selection, setSelection] = createSignal<readonly string[]>(EMPTY_KEYS)
  const [groups, setGroups] = createSignal<MenuItem[][]>([])
  let tree: TreeHandle<unknown> | undefined
  return (
    <Show when={props.state.savedGroups.available}>
      <ExplorerSection
        id="saved-tab-groups"
        title="Saved Groups"
        icon="bookmark"
        count={props.state.savedGroups.rows.length}
        defaultOpen={false}
        fit
        actions={[
          {
            id: 'refresh',
            icon: 'refresh-cw',
            label: 'Refresh Saved Tab Groups',
            disabled: props.state.savedGroups.loading,
            run: () => props.commands.refreshSavedExplorerGroups()
          }
        ]}
      >
        <div class="flex max-h-48 min-h-0 flex-col">
          <TreeContextMenu
            groups={groups()}
            ariaLabel="Saved group actions"
            returnFocus={() => tree?.element}
          >
            <Tree
              ref={api => {
                tree = api
              }}
              items={props.state.savedGroups.rows}
              itemKey={row => row.id}
              label="Saved tab groups"
              focused={focused()}
              selection={selection()}
              onFocusedChange={setFocused}
              onSelectionChange={setSelection}
              typeAheadLabel={row => row.name}
              onOpen={row => props.commands.openSavedExplorerGroup(row.id)}
              onContextMenu={(event, row) => {
                const prepared = props.commands.prepareSavedExplorerGroupMenu(row?.id ?? null)
                setGroups(menuItems(prepared, props.commands))
                if (!prepared.length) event.stopPropagation()
              }}
              renderRow={context => (
                <TreeRow
                  flat
                  label={context.item.name}
                  aria-description={context.item.memberPaths.join(', ')}
                  icon="bookmark"
                  description={`${context.item.memberPaths.length} files${context.item.pending ? ' · Unsaved group changes' : ''}`}
                  selected={context.selected}
                  focused={context.focused}
                  actions={
                    <TreeActionButton
                      icon="ellipsis"
                      label={`Actions for saved group ${context.item.name}`}
                      size="xs"
                      variant="ghost"
                      onClick={showRowMenu}
                    />
                  }
                  decorations={
                    <Show
                      when={
                        context.item.syncing ||
                        props.state.savedGroups.pendingId === context.item.id
                      }
                    >
                      <Spinner label="Updating saved group" />
                    </Show>
                  }
                />
              )}
            />
          </TreeContextMenu>
          <Show when={props.state.savedGroups.error}>
            <p role="alert" class="px-4 py-2 text-xs text-[var(--salp-danger)]">
              {props.state.savedGroups.error}
            </p>
          </Show>
          <Show when={!props.state.savedGroups.rows.length && !props.state.savedGroups.error}>
            <p
              class="px-4 pt-0 pb-2.5 text-xs text-[var(--salp-text-muted)]"
              role={props.state.savedGroups.loading ? 'status' : undefined}
            >
              {props.state.savedGroups.loading
                ? 'Reading saved groups…'
                : 'Save a tab group from its menu to keep it here.'}
            </p>
          </Show>
        </div>
      </ExplorerSection>
    </Show>
  )
}

import { createSignal, Show } from 'solid-js'
import {
  SidebarSection,
  Spinner,
  Tree,
  TreeActionButton,
  TreeContextMenu,
  TreeRow,
  type MenuItem,
  type TreeHandle
} from '@salplabs/ui'
import type { Explorer } from '../runtime/explorer'
import { showRowMenu } from './showRowMenu'

export function SavedGroups(props: { saved: NonNullable<Explorer['savedGroups']> }) {
  const [groups, setGroups] = createSignal<MenuItem[][]>([])
  let tree: TreeHandle<unknown> | undefined
  return (
    <SidebarSection
      id="saved-tab-groups"
      title="Saved Groups"
      icon="bookmark"
      count={props.saved.list().length}
      defaultOpen={false}
      fit
      actions={[
        {
          id: 'refresh',
          icon: 'refresh-cw',
          label: 'Refresh Saved Tab Groups',
          disabled: props.saved.loading(),
          run: () => props.saved.reload()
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
            items={props.saved.list()}
            itemKey={group => group.id}
            label="Saved tab groups"
            focused={props.saved.focused()}
            selection={props.saved.selection()}
            onFocusedChange={key => props.saved.setFocused(key)}
            onSelectionChange={keys => props.saved.setSelection(keys)}
            typeAheadLabel={group => group.name}
            onOpen={group => void props.saved.open(group)}
            onContextMenu={(event, group) => {
              const menu = props.saved.menu(group)
              setGroups(menu)
              if (!menu.length) event.stopPropagation()
            }}
            renderRow={context => (
              <TreeRow
                flat
                label={context.item.name}
                aria-description={context.item.members.map(member => member.memberPath).join(', ')}
                icon="bookmark"
                description={`${context.item.members.length} files${props.saved.hasPending(context.item.id) ? ' · Unsaved group changes' : ''}`}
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
                  <Show when={props.saved.updating(context.item)}>
                    <Spinner label="Updating saved group" />
                  </Show>
                }
              />
            )}
          />
        </TreeContextMenu>
        <Show when={props.saved.error()}>
          <p role="alert" class="px-4 py-2 text-xs text-[var(--salp-danger)]">
            {props.saved.error()}
          </p>
        </Show>
        <Show when={!props.saved.list().length && !props.saved.error()}>
          <p
            class="px-4 pt-0 pb-2.5 text-xs text-[var(--salp-text-muted)]"
            role={props.saved.loading() ? 'status' : undefined}
          >
            {props.saved.loading()
              ? 'Reading saved groups…'
              : 'Save a tab group from its menu to keep it here.'}
          </p>
        </Show>
      </div>
    </SidebarSection>
  )
}

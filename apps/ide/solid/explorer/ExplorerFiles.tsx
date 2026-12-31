import { createEffect, createMemo, createSignal, lazy, Loading, onSettled, Show } from 'solid-js'
import {
  Alert,
  Button,
  Empty,
  SidebarFilterInput,
  SidebarSection,
  Tree,
  TreeContextMenu,
  TreeRow,
  classes,
  useSidebarSections,
  whileShown,
  type MenuHeader,
  type MenuItem,
  type TreeHandle
} from '@salpland/ui'
import { MOST_MATCHES, parentPath } from '../../app/utils/fileTree'
import { isUiInputTarget } from '../../app/utils/keyboard'
import type { Explorer, ExplorerEntryRow, ExplorerRow } from '../runtime/explorer'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { afterFirstPaint } from '../utils/afterFirstPaint'
import { ExplorerFileRow } from './ExplorerFileRow'
import { NameInput } from './NameInput'
import { useExplorerDrag } from './useExplorerDrag'

// Nothing asks for a dialog before the first click, so they load once the tree has painted.
const ExplorerDialogs = lazy(() =>
  import('./ExplorerDialogs').then(m => ({ default: m.ExplorerDialogs }))
)

// Opening an application menu moves focus, but its Edit commands still mean the tree's rows.
// Other menus' triggers take over: focus returns to them once their menu closes.
const KEEPS_EDIT =
  '[role="menu"], [role="menubar"], [aria-haspopup="menu"][aria-label="Application menu"]'

export function ExplorerFiles(props: { explorer: Explorer }) {
  const rows = () => props.explorer.rows()
  const filter = () => props.explorer.filter
  const [tree, setTree] = createSignal<TreeHandle<ExplorerRow> | undefined>(undefined, {
    ownedWrite: true
  })
  const [menu, setMenu] = createSignal<MenuItem[][]>([])
  const [header, setHeader] = createSignal<MenuHeader>()
  const actionsReady = afterFirstPaint(() => rows().length > 0)
  const dialogsReady = afterFirstPaint(() => true)
  const drag = useExplorerDrag(props)
  // Not in the row's property: a condition there is a new memo each time the row reads it.
  const isDropTarget = ({ path }: ExplorerEntryRow) => !!path && path === drag.dropTarget()
  const sections = useSidebarSections()
  // The input of a new entry is in this section. A collapsed one would hide it.
  const naming = createMemo(
    () => props.explorer.input.creating() !== null || props.explorer.input.renaming() !== null
  )
  createEffect(naming, active => {
    if (active) sections?.setOpen('files', true)
  })
  useSidebarPanelFocus('explorer', () => queueMicrotask(() => tree()?.focus()))
  // A hidden tree cannot scroll, and its rows wait until it shows.
  const revealRequest = whileShown(() => props.explorer.revealRequest())
  const decorations = whileShown(() => props.explorer.decorations())
  createEffect(
    () => ({ request: revealRequest(), tree: tree() }),
    ({ request, tree }) => {
      if (request?.key) tree?.reveal(request.key, { focus: request.focus, align: request.align })
      else if (request?.focus) tree?.focus()
    }
  )
  onSettled(() => {
    const trackFocus = ({ target }: Event) => {
      if (!(target instanceof Element)) return
      if (tree()?.element?.contains(target)) props.explorer.setOwnsEdit(!isUiInputTarget(target))
      else if (!target.closest(KEEPS_EDIT)) props.explorer.setOwnsEdit(false)
    }
    document.addEventListener('focusin', trackFocus)
    document.addEventListener('pointerdown', trackFocus, true)
    return () => {
      document.removeEventListener('focusin', trackFocus)
      document.removeEventListener('pointerdown', trackFocus, true)
      props.explorer.setOwnsEdit(false)
    }
  })
  return (
    <>
      <SidebarSection
        id="files"
        title="Files"
        icon="folder-tree"
        actions={[
          {
            id: 'new-file',
            icon: 'file-plus',
            label: 'New File…',
            run: () => props.explorer.create('file')
          },
          {
            id: 'new-folder',
            icon: 'folder-plus',
            label: 'New Folder…',
            run: () => props.explorer.create('directory')
          },
          {
            id: 'trash',
            icon: 'trash-2',
            label: 'Project Trash',
            run: () => props.explorer.trash.setOpen(true)
          },
          {
            id: 'refresh',
            icon: 'refresh-cw',
            label: 'Refresh Explorer',
            loading: props.explorer.loading(),
            run: () => props.explorer.refresh()
          },
          {
            id: 'collapse',
            icon: 'chevrons-down-up',
            label: 'Collapse Folders in Explorer',
            run: () => props.explorer.collapseAll()
          }
        ]}
      >
        <div class="shrink-0 px-2 pt-0.5 pb-1.5">
          <SidebarFilterInput
            label="Filter files"
            value={filter().query()}
            onValueChange={value => filter().setQuery(value)}
            placeholder="Filter files"
            loading={filter().loading()}
            onSubmit={() => tree()?.focus()}
            onArrowDown={() => tree()?.focus()}
          />
          <Show when={filter().active() && !filter().loading()}>
            <p class="px-1 pt-1 text-2xs text-[var(--salp-text-muted)]">
              {filter().count() === 0
                ? 'No files match'
                : `${filter().count()}${filter().count() >= MOST_MATCHES ? '+' : ''} matching ${filter().count() === 1 ? 'file' : 'files'}`}
            </p>
          </Show>
        </div>
        <Show when={props.explorer.error()}>
          {error => (
            <Alert
              tone="danger"
              variant="subtle"
              title={error()}
              class="mx-2 mb-2"
              onClose={() => props.explorer.dismissError()}
            />
          )}
        </Show>
        <div
          class={classes('relative flex min-h-0 flex-1 flex-col', {
            'bg-[var(--salp-state-selected)] shadow-[var(--salp-shadow-raised)]':
              drag.dropTarget() === ''
          })}
          data-salp-drop-zone="explorer"
          ref={drag.setDropZone}
          onDragOver={drag.onDragOver}
          onDrop={drag.onDrop}
          onDragLeave={drag.onDragLeave}
        >
          <TreeContextMenu
            groups={menu()}
            header={header()}
            density="compact"
            ariaLabel="File actions"
            returnFocus={() => tree()?.element}
          >
            <Tree
              ref={setTree}
              items={rows()}
              itemKey={row => row.key}
              label="Project files"
              rowHeight={26}
              multiselect
              focused={props.explorer.focused()}
              selection={props.explorer.selection()}
              onFocusedChange={key => props.explorer.setFocused(key)}
              onSelectionChange={keys => props.explorer.setSelection(keys)}
              isSelectable={row => row.type === 'entry'}
              typeAheadLabel={row => (row.type === 'entry' ? row.name : '')}
              rowLevel={row => row.depth + 1}
              rowExpanded={row =>
                row.type === 'entry' && row.kind === 'directory' ? row.expanded : undefined
              }
              onOpen={(row, options) => props.explorer.open(row, options)}
              onRename={row => props.explorer.rename(row)}
              onExpand={row => props.explorer.expand(row)}
              onCollapse={row => props.explorer.collapse(row)}
              onKeyDown={(event, row, selected) => props.explorer.keydown(event, row, selected)}
              onContextMenu={(event, row, selected) => {
                const entry = row?.type === 'entry' ? row : null
                const groups = props.explorer.menu(entry, selected)
                setMenu(groups)
                setHeader(menuHeader(entry, selected, props.explorer))
                if (!groups.length) event.stopPropagation()
              }}
              renderRow={context => (
                <Show
                  when={context.item.type === 'entry'}
                  fallback={
                    <TreeRow
                      label=""
                      depth={context.item.depth}
                      directory={context.item.kind === 'directory'}
                      icon={context.item.kind === 'directory' ? 'folder' : 'file'}
                      selected
                    >
                      <NameInput
                        input={props.explorer.input}
                        label={
                          context.item.kind === 'directory' ? 'New folder name' : 'New file name'
                        }
                        pending={props.explorer.pending()}
                      />
                    </TreeRow>
                  }
                >
                  <div
                    class="h-full"
                    onPointerDown={event => drag.start(event, context.item as ExplorerEntryRow)}
                  >
                    <ExplorerFileRow
                      row={context.item as ExplorerEntryRow}
                      explorer={props.explorer}
                      decorations={decorations()}
                      selected={context.selected}
                      focused={context.focused}
                      actionsReady={actionsReady()}
                      dropTarget={isDropTarget(context.item as ExplorerEntryRow)}
                    />
                  </div>
                </Show>
              )}
            />
          </TreeContextMenu>
          <Show when={!rows().length && !props.explorer.loading() && !filter().active()}>
            <Empty
              compact
              icon="folder-open"
              title="This project is empty"
              description="Create a file or drop files here to add them."
              actions={
                <Button
                  icon="file-plus"
                  tone="primary"
                  onClick={() => props.explorer.create('file')}
                >
                  New File
                </Button>
              }
            />
          </Show>
        </div>
      </SidebarSection>
      <Show when={dialogsReady()}>
        <Loading>
          <ExplorerDialogs explorer={props.explorer} returnFocus={() => tree()?.element} />
        </Loading>
      </Show>
    </>
  )
}

/** Names what the menu acts on: the row, the selection it belongs to, or the project. */
function menuHeader(
  row: ExplorerEntryRow | null,
  selected: readonly ExplorerRow[],
  explorer: Explorer
): MenuHeader {
  if (!row) return { icon: 'folder', title: explorer.projectName(), detail: 'Project root' }
  if (selected.length > 1 && selected.some(item => item.key === row.key))
    return { icon: 'files', title: `${selected.length} items`, detail: 'Selection' }
  const { icon, color } = explorer.resolveIcon(row.path, row.kind, row.expanded)
  return {
    icon,
    iconColor: color ?? undefined,
    title: row.name,
    detail: parentPath(row.path) || 'Project root'
  }
}

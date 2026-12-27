import { createEffect, createSignal, Show } from 'solid-js'
import {
  Alert,
  Button,
  Empty,
  SidebarFilterInput,
  SidebarInlineInput as ExplorerInlineInput,
  SidebarSection as ExplorerSection,
  Tree,
  TreeContextMenu,
  TreeRow,
  type MenuHeader
} from '@salpland/ui'
import type { ExplorerEntryRow, ExplorerIcon, ExplorerRow } from './contracts'
import type { SolidExplorerProps } from './types'
import { menuItems, parentPath } from './explorerMenus'
import { afterFirstPaint } from '../utils/afterFirstPaint'
import { ExplorerFileRow } from './ExplorerFileRow'
import { ExplorerDialogs } from './ExplorerDialogs'
import { useExplorerFiles } from './useExplorerFiles'

export function ExplorerFiles(props: SolidExplorerProps) {
  const {
    rows,
    focused,
    setFocused,
    selection,
    setSelection,
    groups,
    setGroups,
    dropTarget,
    dismissedError,
    setDismissedError,
    targetDirectory,
    bindDropTarget,
    startDrag,
    onDragOver,
    onDrop,
    onDragLeave,
    tree,
    setTree
  } = useExplorerFiles(props)
  const [dropZone, setDropZone] = createSignal<HTMLDivElement>()
  const actionsReady = afterFirstPaint(() => rows().length > 0)
  const [header, setHeader] = createSignal<MenuHeader>()
  createEffect(dropZone, element => (element ? bindDropTarget(element) : undefined))
  return (
    <>
      <ExplorerSection
        id="files"
        title="Files"
        icon="folder-tree"
        actions={[
          {
            id: 'new-file',
            icon: 'file-plus',
            label: 'New File…',
            run: () => props.commands.createExplorerEntry('file', targetDirectory())
          },
          {
            id: 'new-folder',
            icon: 'folder-plus',
            label: 'New Folder…',
            run: () => props.commands.createExplorerEntry('directory', targetDirectory())
          },
          {
            id: 'trash',
            icon: 'trash-2',
            label: 'Project Trash',
            run: () => props.commands.setExplorerTrashOpen?.(true)
          },
          {
            id: 'refresh',
            icon: 'refresh-cw',
            label: 'Refresh Explorer',
            loading: props.state.loading,
            run: () => {
              setDismissedError(null)
              props.commands.refreshExplorer()
            }
          },
          {
            id: 'collapse',
            icon: 'chevrons-down-up',
            label: 'Collapse Folders in Explorer',
            run: () => props.commands.collapseExplorer()
          }
        ]}
      >
        <div class="shrink-0 px-2 pt-0.5 pb-1.5">
          <SidebarFilterInput
            label="Filter files"
            value={props.state.filter.query}
            onValueChange={value => props.commands.setExplorerFilter(value)}
            placeholder="Filter files"
            loading={props.state.filter.loading}
            onSubmit={() => tree()?.focus()}
            onArrowDown={() => tree()?.focus()}
          />
          <Show when={props.state.filter.active && !props.state.filter.loading}>
            <p class="px-1 pt-1 text-2xs text-[var(--salp-text-muted)]">
              {props.state.filter.count === 0
                ? 'No files match'
                : `${props.state.filter.count}${props.state.filter.capped ? '+' : ''} matching ${props.state.filter.count === 1 ? 'file' : 'files'}`}
            </p>
          </Show>
        </div>
        <Show when={props.state.error && props.state.error !== dismissedError()}>
          <Alert
            tone="danger"
            variant="subtle"
            title={props.state.error}
            class="mx-2 mb-2"
            onClose={() => setDismissedError(props.state.error)}
          />
        </Show>
        <div
          class={[
            'relative flex min-h-0 flex-1 flex-col',
            {
              'bg-[var(--salp-state-selected)] shadow-[var(--salp-shadow-raised)]':
                dropTarget() === ''
            }
          ]}
          data-salp-drop-zone="explorer"
          ref={setDropZone}
          onDragOver={onDragOver}
          onDrop={onDrop}
          onDragLeave={onDragLeave}
        >
          <TreeContextMenu
            groups={groups()}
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
              focused={focused()}
              selection={selection()}
              onFocusedChange={setFocused}
              onSelectionChange={setSelection}
              isSelectable={row => row.type === 'entry'}
              typeAheadLabel={row => (row.type === 'entry' ? row.name : '')}
              rowLevel={row => row.depth + 1}
              rowExpanded={row =>
                row.type === 'entry' && row.kind === 'directory' ? row.expanded : undefined
              }
              onOpen={(row, options) => {
                if (row.type === 'entry' && props.state.inlineEdit?.key !== row.key)
                  props.commands.openExplorerEntry(row.key, options)
              }}
              onRename={row => {
                if (row.type === 'entry' && props.state.inlineEdit?.key !== row.key)
                  props.commands.renameExplorerEntry(row.key)
              }}
              onExpand={row => {
                if (row.type === 'entry') props.commands.expandExplorerEntry(row.key)
              }}
              onCollapse={row => {
                if (row.type === 'entry') props.commands.collapseExplorerEntry(row.key)
              }}
              onKeyDown={(event, row, selected) =>
                props.commands.explorerKeydown(
                  event,
                  row?.key ?? null,
                  selected.map(item => item.key)
                )
              }
              onContextMenu={(event, row, selected) => {
                const prepared = props.commands.prepareExplorerMenu(
                  row?.type === 'entry' ? row.key : null,
                  selected.map(item => item.key)
                )
                setGroups(menuItems(prepared, props.commands))
                setHeader(menuHeader(row, selected, props.state))
                if (!prepared.length) event.stopPropagation()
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
                      <Show when={props.state.inlineEdit}>
                        {edit => (
                          <ExplorerInlineInput
                            value={edit().value}
                            label={
                              edit().entryKind === 'directory' ? 'New folder name' : 'New file name'
                            }
                            pending={edit().pending}
                            message={
                              edit().message
                                ? {
                                    text: edit().message!.message,
                                    severity: edit().message!.severity
                                  }
                                : null
                            }
                            onValueChange={value => props.commands.setExplorerInput(value)}
                            onCommit={() => props.commands.commitExplorerInput()}
                            onCancel={() => props.commands.cancelExplorerInput()}
                          />
                        )}
                      </Show>
                    </TreeRow>
                  }
                >
                  <div
                    class="h-full"
                    onPointerDown={event => startDrag(event, context.item as ExplorerEntryRow)}
                  >
                    <ExplorerFileRow
                      row={context.item as ExplorerEntryRow}
                      state={props.state}
                      commands={props.commands}
                      selected={context.selected}
                      focused={context.focused}
                      actionsReady={actionsReady()}
                      dropTarget={
                        dropTarget() !== null &&
                        dropTarget() !== '' &&
                        context.item.type === 'entry' &&
                        context.item.path === dropTarget()
                      }
                    />
                  </div>
                </Show>
              )}
            />
          </TreeContextMenu>
          <Show
            when={
              !rows().length &&
              !props.state.loading &&
              !props.state.filter.active &&
              !props.state.inlineEdit
            }
          >
            <Empty
              compact
              icon="folder-open"
              title="This project is empty"
              description="Create a file or drop files here to add them."
              actions={
                <Button
                  icon="file-plus"
                  tone="primary"
                  onClick={() => props.commands.createExplorerEntry('file')}
                >
                  New File
                </Button>
              }
            />
          </Show>
        </div>
      </ExplorerSection>
      <ExplorerDialogs
        state={props.state}
        commands={props.commands}
        returnFocus={() => tree()?.element}
      />
    </>
  )
}

/** Names what the menu acts on: the row, the selection it belongs to, or the project. */
function menuHeader(
  row: ExplorerRow | null,
  selected: readonly ExplorerRow[],
  state: { projectName: string; icons: Readonly<Record<string, ExplorerIcon>> }
): MenuHeader {
  const entries = selected.filter(item => item.type === 'entry')
  if (row?.type !== 'entry')
    return { icon: 'folder', title: state.projectName || 'Project', detail: 'Project root' }
  if (entries.length > 1 && entries.some(item => item.key === row.key))
    return { icon: 'files', title: `${entries.length} items`, detail: 'Selection' }
  const icon = row.icon ?? state.icons[row.path]
  return {
    icon: icon?.icon ?? (row.kind === 'directory' ? 'folder' : 'file'),
    iconColor: icon?.color,
    title: row.name,
    detail: parentPath(row.path) || 'Project root'
  }
}

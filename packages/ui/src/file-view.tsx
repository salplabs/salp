import { createMemo, createSignal, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Tree, TreeRow, type TreeHandle, type TreeProps } from './tree'
import { SidebarFilterInput } from './sidebar'
import { Empty } from './empty'

/** The same path/name/kind shape used by the project explorer. */
export type FileViewEntry = { path: string; name: string; kind: 'file' | 'directory' }
export type FileViewRow = FileViewEntry & { depth: number }
export type FileViewProps = {
  entries: readonly FileViewEntry[]
  label: string
  searchLabel?: string
  empty?: JSX.Element
  busy?: boolean
  selection?: readonly string[]
  onSelectionChange?(paths: string[]): void
  onOpen?(entry: FileViewEntry): void
  onContextMenu?: TreeProps<FileViewRow>['onContextMenu']
  actions?: JSX.Element
  /** Customize the row label and icon while keeping the original path for search and file actions. */
  appearance?(entry: FileViewEntry): { label?: string; icon?: string }
  /** Trailing marks of a row, such as how its file changed. */
  decorations?(entry: FileViewEntry): JSX.Element
  /** Filters by the host's own search field, instead of one above the tree. */
  query?: string
  /** Start with every folder open. */
  defaultExpanded?: boolean
}

const nameOrder = new Intl.Collator(undefined, { numeric: true })

/** The folder holding `path`; empty at the root. */
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

/** Searchable, virtualized file tree with shared selection and keyboard behavior. */
export function FileView(props: FileViewProps) {
  const [ownQuery, setQuery] = createSignal('')
  const query = () => props.query ?? ownQuery()
  const [focused, setFocused] = createSignal<string | null>(null)
  const [selection, setSelection] = createSignal<readonly string[]>([])
  let treeHandle: TreeHandle<FileViewRow> | undefined
  const words = createMemo(() => query().trim().toLowerCase().split(/\s+/).filter(Boolean))
  const searching = createMemo(() => words().length > 0)
  const label = (entry: FileViewEntry) => props.appearance?.(entry).label ?? entry.name
  const childrenByFolder = createMemo(() => {
    const entries = new Map<string, FileViewEntry>()
    for (const entry of props.entries) entries.set(entry.path, entry)
    // Folders the entries do not list. A known folder has known parents, so the walk stops there.
    for (const entry of props.entries)
      for (
        let path = folderOf(entry.path);
        path && entries.get(path)?.kind !== 'directory';
        path = folderOf(path)
      )
        entries.set(path, { path, name: path.slice(path.lastIndexOf('/') + 1), kind: 'directory' })
    const children = new Map<string, FileViewEntry[]>()
    for (const entry of entries.values()) {
      const parent = folderOf(entry.path)
      const siblings = children.get(parent)
      if (siblings) siblings.push(entry)
      else children.set(parent, [entry])
    }
    for (const rows of children.values())
      rows.sort(
        (a, b) =>
          Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
          nameOrder.compare(a.name, b.name)
      )
    return children
  })
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(
    new Set(untrack(() => (props.defaultExpanded ? childrenByFolder().keys() : [])))
  )
  const searchPaths = createMemo(() =>
    searching() ? props.entries.map(entry => entry.path.toLowerCase()) : []
  )
  const rows = createMemo(() => {
    const terms = words()
    const children = childrenByFolder()
    const visible = new Set<string>()
    if (terms.length)
      for (const [index, searchPath] of searchPaths().entries()) {
        if (!terms.every(word => searchPath.includes(word))) continue
        // Folders above a visible path are visible already.
        for (
          let path = props.entries[index]!.path;
          path && !visible.has(path);
          path = folderOf(path)
        )
          visible.add(path)
      }
    const result: FileViewRow[] = []
    const visit = (parent: string, depth: number) => {
      for (const entry of children.get(parent) ?? []) {
        if (terms.length && !visible.has(entry.path)) continue
        result.push({ ...entry, depth })
        if (entry.kind === 'directory' && (terms.length || expanded().has(entry.path)))
          visit(entry.path, depth + 1)
      }
    }
    visit('', 0)
    return result
  })
  const expand = (path: string, open: boolean) =>
    setExpanded(previous => {
      const next = new Set(previous)
      if (open) next.add(path)
      else next.delete(path)
      return next
    })
  const focusTree = () => {
    if (treeHandle?.element?.isConnected) treeHandle.focus()
  }
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <Show when={props.query === undefined}>
        <div
          class="shrink-0 border-b border-[var(--salp-divider-color)] bg-[var(--salp-surface-muted)] px-2 py-1.5"
          onContextMenu={event => event.stopPropagation()}
        >
          <SidebarFilterInput
            label={props.searchLabel ?? 'Search files'}
            placeholder="Search by name or path…"
            value={query()}
            onValueChange={setQuery}
            onSubmit={focusTree}
            onArrowDown={focusTree}
          />
        </div>
      </Show>
      {props.actions}
      <Show when={props.entries.length} fallback={props.empty}>
        <Show
          when={rows().length}
          fallback={
            <Empty
              variant="sidebar"
              icon="search"
              title="No matching files"
              description="Try another name or path."
              role="status"
            />
          }
        >
          <Tree
            items={rows()}
            itemKey={row => row.path}
            label={props.label}
            rowHeight={26}
            busy={props.busy}
            multiselect
            ref={handle => {
              treeHandle = handle
            }}
            focused={focused()}
            onFocusedChange={setFocused}
            selection={props.selection ?? selection()}
            onSelectionChange={paths => {
              setSelection(paths)
              props.onSelectionChange?.(paths)
            }}
            typeAheadLabel={label}
            rowLevel={row => row.depth + 1}
            rowExpanded={row =>
              row.kind === 'directory' ? searching() || expanded().has(row.path) : undefined
            }
            onExpand={row => expand(row.path, true)}
            onCollapse={row => expand(row.path, false)}
            onOpen={row => {
              if (row.kind === 'directory') expand(row.path, !expanded().has(row.path))
              else props.onOpen?.(row)
            }}
            onContextMenu={props.onContextMenu}
            rowTooltip={row => row.path}
            renderRow={row => (
              <TreeRow
                label={label(row.item)}
                depth={row.item.depth}
                directory={row.item.kind === 'directory'}
                expanded={searching() || expanded().has(row.item.path)}
                selected={row.selected}
                focused={row.focused}
                icon={
                  props.appearance?.(row.item).icon ??
                  (row.item.kind === 'directory' ? 'folder' : 'file')
                }
                decorations={props.decorations?.(row.item)}
              />
            )}
          />
        </Show>
      </Show>
    </div>
  )
}

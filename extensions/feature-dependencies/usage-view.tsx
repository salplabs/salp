import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import type { FileReferences, ProjectFiles, TextPosition } from '@salpland/ide-extension-api'
import { Empty, Icon, TreeOutline, TreeOutlineItem } from '@salpland/ui'
import { usageRows, type Direction, type Lookup, type UsageRow } from './usage-model'

const fileName = (path: string) => path.split('/').at(-1) ?? path
const folder = (path: string) => path.split('/').slice(0, -1).join('/')
const position = (at: TextPosition) => `${at.line + 1}:${at.character + 1}`
const asType = <T extends UsageRow['type']>(row: UsageRow, type: T) =>
  row.type === type ? (row as Extract<UsageRow, { type: T }>) : undefined

/** Who uses a file ("Used by") or what it uses ("Uses"); for a function, its callers or callees. */
export function UsageView(props: {
  references: FileReferences
  direction: Direction
  load(path: string): Promise<FileReferences>
  files: Pick<ProjectFiles, 'icon' | 'open'>
}) {
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const [lookups, setLookups] = createSignal<Record<string, Lookup | undefined>>({})
  const [selected, setSelected] = createSignal<string | null>(null)
  const [openError, setOpenError] = createSignal('')
  const tree = createMemo(() =>
    usageRows({
      root: props.references,
      direction: props.direction,
      expanded: expanded(),
      lookups: lookups()
    })
  )
  const rowById = createMemo(() => new Map(tree().rows.map(row => [row.id, row])))
  const callTree = () => props.references.kind === 'function'
  const label = () =>
    props.direction === 'incoming'
      ? callTree()
        ? 'Callers'
        : 'Used by'
      : callTree()
        ? 'Callees'
        : 'Uses'

  /** The latest request per path; older answers are dropped. */
  const requests = new Map<string, number>()
  let nextRequest = 0
  function lookup(path: string) {
    // Every expand fetches current references. A node that loaded before
    // keeps its rows until they arrive, and keeps them, marked stale, if the
    // refresh fails; a refresh in flight clears the last failure. A new root
    // remounts this view.
    const request = ++nextRequest
    requests.set(path, request)
    setLookups(current => {
      const known = current[path]
      // Unchanged rows keep their object, so the tree is not rebuilt.
      if (known?.status === 'ready' && !known.stale) return current
      const next: Lookup =
        known?.status === 'ready'
          ? { status: 'ready', references: known.references }
          : { status: 'loading' }
      return { ...current, [path]: next }
    })
    const settle = (next: (known: Lookup | undefined) => Lookup) => {
      if (requests.get(path) !== request) return
      requests.delete(path)
      setLookups(current => ({ ...current, [path]: next(current[path]) }))
    }
    // A loader that throws instead of rejecting fails the same way.
    Promise.resolve()
      .then(() => props.load(path))
      .then(
        references => settle(() => ({ status: 'ready', references })),
        cause => {
          const message = cause instanceof Error ? cause.message : String(cause)
          settle(known =>
            known?.status === 'ready' ? { ...known, stale: message } : { status: 'error', message }
          )
        }
      )
  }
  function toggle(id: string, open: boolean) {
    setExpanded(current => {
      const next = new Set(current)
      if (open) next.add(id)
      else {
        // Collapsing closes the subtree, so reopening it fetches each
        // nested node again as it is expanded.
        const prefix = `${id}\u0000`
        for (const known of current)
          if (known === id || known.startsWith(prefix)) next.delete(known)
      }
      return next
    })
    const row = rowById().get(id)
    if (open && row?.type === 'file' && row.nested) lookup(row.link.path)
  }
  async function activate(row: UsageRow | undefined) {
    if (!row || row.type === 'status') return
    setOpenError('')
    try {
      if (row.type === 'file') {
        if (row.link.exists) await props.files.open(row.link.path)
      } else {
        const at = row.site.range?.start
        await props.files.open(row.path, at ? { at } : {})
      }
    } catch (cause) {
      setOpenError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <Switch>
        <Match when={tree().rows.length === 0}>
          <Empty
            class="flex-1"
            icon="search"
            title={props.direction === 'incoming' ? 'No known uses' : 'Uses no files'}
            description={
              props.direction === 'outgoing'
                ? 'The project index found no files this one names.'
                : props.references.complete
                  ? 'Nothing in the project references this file.'
                  : 'Nothing references this file statically. Scripts may still use it at runtime.'
            }
          />
        </Match>
        <Match when={true}>
          <TreeOutline
            ariaLabel={`${label()} ${fileName(props.references.path)}`}
            class="min-h-0 flex-1 overflow-y-auto p-1.5"
            items={tree().nodes}
            expanded={[...expanded()]}
            onExpandedChange={toggle}
            value={selected()}
            onValueChange={setSelected}
            onRowKeyDown={(event, value) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              void activate(rowById().get(value))
            }}
          >
            <For each={tree().rows} keyed={row => row.id}>
              {row => <UsageRowView row={row()} selected={selected() === row().id} />}
            </For>
          </TreeOutline>
        </Match>
      </Switch>
      <footer class="flex shrink-0 flex-col gap-1 border-t border-[var(--salp-border)] px-3 py-2 text-xs text-[var(--salp-text-muted)]">
        <Show when={openError()}>
          <p role="alert" class="text-[var(--salp-danger)]">
            {openError()}
          </p>
        </Show>
        <Show when={!props.references.complete}>
          <p>Scripts in this project may use files at runtime, so this list can be incomplete.</p>
        </Show>
        <p>{props.references.coverage}</p>
      </footer>
    </div>
  )

  function UsageRowView(rowProps: { row: UsageRow; selected: boolean }) {
    const indent = () => ({ 'padding-inline-start': `${0.5 + rowProps.row.depth * 1.25}rem` })
    const rowClass = () => [
      'flex min-h-7 cursor-pointer items-center gap-2 rounded-sm pe-2 text-ui hover:bg-[var(--salp-state-hover)]',
      { 'bg-[var(--salp-state-selected)]': rowProps.selected }
    ]
    return (
      <Switch>
        <Match when={asType(rowProps.row, 'file')}>
          {file => {
            const appearance = () => props.files.icon(file().link.path, file().link.kind)
            const open = () => expanded().has(file().id)
            return (
              <TreeOutlineItem
                value={file().id}
                label={`${file().link.path}${file().recursive ? ', recursive' : ''}`}
                class={rowClass()}
                style={indent()}
                title={file().link.path}
                onClick={() => {
                  setSelected(file().id)
                  if (file().expandable) toggle(file().id, !open())
                }}
                onDblClick={() => void activate(file())}
              >
                <Icon
                  name={file().expandable ? (open() ? 'chevron-down' : 'chevron-right') : 'dot'}
                  size={12}
                  class="shrink-0 text-[var(--salp-text-muted)]"
                  aria-hidden="true"
                />
                <Icon
                  name={appearance().icon}
                  size={14}
                  class="shrink-0"
                  style={{ color: appearance().color ?? 'var(--salp-text-muted)' }}
                  aria-hidden="true"
                />
                <span class="truncate">{fileName(file().link.path)}</span>
                <span class="min-w-0 truncate text-xs text-[var(--salp-text-muted)]">
                  {folder(file().link.path)}
                </span>
                <Show when={file().recursive}>
                  <span class="ms-auto shrink-0 text-xs text-[var(--salp-text-muted)]">
                    Recursive
                  </span>
                </Show>
                <Show when={!file().link.exists}>
                  <span class="ms-auto shrink-0 text-xs text-[var(--salp-text-muted)]">
                    Not in project
                  </span>
                </Show>
              </TreeOutlineItem>
            )
          }}
        </Match>
        <Match when={asType(rowProps.row, 'site')}>
          {site => (
            <TreeOutlineItem
              value={site().id}
              label={`${site().site.value} in ${site().path}`}
              class={rowClass()}
              style={indent()}
              onClick={() => {
                setSelected(site().id)
                void activate(site())
              }}
            >
              <span class="truncate font-mono text-xs">{site().site.value}</span>
              <Show when={site().site.range}>
                {range => (
                  <span class="ms-auto shrink-0 text-xs tabular-nums text-[var(--salp-text-muted)]">
                    {position(range().start)}
                  </span>
                )}
              </Show>
            </TreeOutlineItem>
          )}
        </Match>
        <Match when={asType(rowProps.row, 'status')}>
          {status => (
            <TreeOutlineItem
              value={status().id}
              label={status().text}
              class="flex min-h-7 items-center text-xs"
              style={indent()}
            >
              <span
                class={
                  status().tone === 'danger'
                    ? 'text-[var(--salp-danger)]'
                    : 'text-[var(--salp-text-muted)]'
                }
              >
                {status().text}
              </span>
            </TreeOutlineItem>
          )}
        </Match>
      </Switch>
    )
  }
}

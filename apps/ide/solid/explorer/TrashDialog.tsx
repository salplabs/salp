import { createSignal, For, Show } from 'solid-js'
import {
  Badge,
  Button,
  ConfirmationDialog,
  Dialog,
  Empty,
  Icon,
  Input,
  ToolbarButton,
  TooltipArea
} from '@salpland/ui'
import type { Explorer } from '../runtime/explorer'

const PAGE_SIZE = 100
const UNITS: readonly [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 31_536_000],
  ['month', 2_592_000],
  ['day', 86_400],
  ['hour', 3600],
  ['minute', 60]
]

/** "3 days ago"; falls back to the raw value when the timestamp is not a date. */
function relativeDeletedAt(value: string, now = Date.now()) {
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return value
  const seconds = Math.round((time - now) / 1000)
  const unit = UNITS.find(([, size]) => Math.abs(seconds) >= size)
  if (!unit) return 'Just now'
  return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(
    Math.round(seconds / unit[1]),
    unit[0]
  )
}
function splitPath(path: string) {
  const index = path.lastIndexOf('/')
  return { name: path.slice(index + 1), directory: index > 0 ? path.slice(0, index) : '' }
}

export function TrashDialog(props: {
  trash: Explorer['trash']
  pending: boolean
  returnFocus: () => HTMLElement | undefined
}) {
  const open = () => props.trash.open()
  const entries = () => props.trash.entries()
  // Closing the dialog starts over with these.
  const [editingId, setEditingId] = createSignal<string | null>(() => (open(), null))
  const [purgeId, setPurgeId] = createSignal<string | null>(() => (open(), null))
  const [emptying, setEmptying] = createSignal(() => (open(), false))
  const [chosenPage, setPage] = createSignal(() => (open(), 0))
  const pageCount = () => Math.max(1, Math.ceil(entries().length / PAGE_SIZE))
  const page = () => Math.min(chosenPage(), pageCount() - 1)
  const retention = () => props.trash.retentionDays()
  const description = () =>
    retention() > 0
      ? `Deleted files stay in this project and are removed for good after ${retention()} ${retention() === 1 ? 'day' : 'days'}. Change this in Settings → Files & Tabs.`
      : 'Deleted files stay in this project until you restore or delete them for good. You can empty Trash automatically in Settings → Files & Tabs.'
  return (
    <>
      <Dialog
        open={open()}
        onOpenChange={open => props.trash.setOpen(open)}
        title="Project Trash"
        description={description()}
        returnFocus={props.returnFocus}
        footer={
          <div class="flex w-full items-center justify-between gap-2">
            <Button
              variant="ghost"
              tone="danger"
              icon="trash-2"
              disabled={props.pending || !entries().length}
              onClick={() => setEmptying(true)}
            >
              Empty Trash…
            </Button>
            <div class="flex items-center gap-2">
              <ToolbarButton
                variant="ghost"
                icon="refresh-cw"
                label="Refresh Trash"
                tooltip="Refresh"
                disabled={props.pending}
                onClick={() => props.trash.refresh()}
              />
              <Button variant="solid" onClick={() => props.trash.setOpen(false)}>
                Done
              </Button>
            </div>
          </div>
        }
      >
        <Show when={props.trash.error()}>
          <p
            role="alert"
            class="mb-3 whitespace-pre-wrap rounded-md bg-[color-mix(in_srgb,var(--salp-danger)_10%,transparent)] px-3 py-2 text-sm text-[var(--salp-danger)]"
          >
            {props.trash.error()}
          </p>
        </Show>
        <Show
          when={entries().length}
          fallback={
            <Empty
              icon="trash-2"
              title="Project Trash is empty"
              description="Files and folders you delete in Explorer show up here."
            />
          }
        >
          <p class="mb-2 text-xs text-[var(--salp-text-muted)]" aria-live="polite">
            {entries().length} {entries().length === 1 ? 'item' : 'items'}
          </p>
          <ul
            class="max-h-96 divide-y divide-[var(--salp-border)] overflow-auto rounded-lg border border-[var(--salp-border)]"
            aria-label="Deleted items"
          >
            <For
              each={entries().slice(page() * PAGE_SIZE, (page() + 1) * PAGE_SIZE)}
              keyed={entry => entry.id}
            >
              {entry => {
                const parts = () => splitPath(entry().path)
                return (
                  <li class="px-3 py-2.5">
                    <div class="flex items-center gap-3">
                      <span
                        class="grid size-8 shrink-0 place-items-center rounded-md bg-[var(--salp-surface-elevated)] text-[var(--salp-text-dimmed)]"
                        aria-hidden="true"
                      >
                        <Icon name={entry().kind === 'directory' ? 'folder' : 'file'} size={16} />
                      </span>
                      <div class="min-w-0 flex-1">
                        <p class="flex min-w-0 text-sm font-medium text-[var(--salp-text-highlighted)]">
                          <TooltipArea content={entry().path} class="truncate">
                            {parts().name}
                          </TooltipArea>
                        </p>
                        <p class="flex min-w-0 items-center gap-1.5 text-xs text-[var(--salp-text-muted)]">
                          <span class="truncate">{parts().directory || 'Project root'}</span>
                          <span aria-hidden="true">·</span>
                          <TooltipArea content={entry().deletedAt} class="shrink-0">
                            <time datetime={entry().deletedAt}>
                              {relativeDeletedAt(entry().deletedAt)}
                            </time>
                          </TooltipArea>
                        </p>
                      </div>
                      <Show when={entry().state !== 'deleted'}>
                        <TooltipArea
                          content={
                            entry().state === 'copying'
                              ? 'Incomplete retained copy; the original file was kept.'
                              : 'Saved copy retained; removal of the original was not confirmed.'
                          }
                        >
                          <Badge
                            tone="warning"
                            variant="soft"
                            label={entry().state === 'copying' ? 'Incomplete' : 'Source kept'}
                          />
                        </TooltipArea>
                      </Show>
                      <div class="flex shrink-0 items-center gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          icon="undo"
                          aria-label={`Restore ${entry().path}`}
                          disabled={props.pending || entry().state === 'copying'}
                          onClick={() => props.trash.restore(entry().id, entry().path)}
                        >
                          Restore
                        </Button>
                        <ToolbarButton
                          size="sm"
                          variant="ghost"
                          icon="folder-open"
                          label={`Restore ${entry().path} to another path`}
                          tooltip="Restore to…"
                          active={editingId() === entry().id}
                          disabled={props.pending || entry().state === 'copying'}
                          onClick={() =>
                            setEditingId(id => (id === entry().id ? null : entry().id))
                          }
                        />
                        <ToolbarButton
                          size="sm"
                          variant="ghost"
                          tone="danger"
                          icon="trash-2"
                          label={`Delete ${entry().path} permanently`}
                          tooltip="Delete permanently"
                          disabled={props.pending}
                          onClick={() => setPurgeId(entry().id)}
                        />
                      </div>
                    </div>
                    <Show when={editingId() === entry().id}>
                      <RestorePathForm
                        path={entry().path}
                        pending={props.pending}
                        onRestore={path => props.trash.restore(entry().id, path)}
                      />
                    </Show>
                  </li>
                )
              }}
            </For>
          </ul>
          <Show when={pageCount() > 1}>
            <div class="mt-3 flex items-center justify-between text-xs text-[var(--salp-text-muted)]">
              <Button
                size="sm"
                variant="ghost"
                icon="chevron-left"
                disabled={page() === 0}
                onClick={() => setPage(page() - 1)}
              >
                Previous
              </Button>
              <span>
                Page {page() + 1} of {pageCount()}
              </span>
              <Button
                size="sm"
                variant="ghost"
                trailingIcon="chevron-right"
                disabled={page() + 1 >= pageCount()}
                onClick={() => setPage(page() + 1)}
              >
                Next
              </Button>
            </div>
          </Show>
        </Show>
      </Dialog>
      <Dialog
        open={purgeId() !== null}
        onOpenChange={open => {
          if (!open) setPurgeId(null)
        }}
        title="Delete permanently?"
        description="This removes the item from Project Trash for good. Files already in your project are unaffected."
        returnFocus={props.returnFocus}
        footer={
          <div class="flex w-full justify-end gap-2">
            <Button variant="ghost" onClick={() => setPurgeId(null)}>
              Cancel
            </Button>
            <Button
              tone="danger"
              variant="solid"
              disabled={props.pending}
              onClick={() => {
                const id = purgeId()
                setPurgeId(null)
                if (id) props.trash.purge(id)
              }}
            >
              Delete permanently
            </Button>
          </div>
        }
      >
        <p class="break-all text-sm">{entries().find(entry => entry.id === purgeId())?.path}</p>
      </Dialog>
      <ConfirmationDialog
        ticket={
          emptying()
            ? {
                id: 'empty-trash',
                title: `Empty Trash?`,
                description: `Permanently delete ${entries().length} ${entries().length === 1 ? 'item' : 'items'} from Project Trash. This cannot be undone.`,
                confirmLabel: 'Empty Trash',
                danger: true
              }
            : null
        }
        pending={props.pending}
        onResolve={(_, confirmed) => {
          setEmptying(false)
          if (confirmed) props.trash.empty()
        }}
      />
    </>
  )
}

function RestorePathForm(props: {
  path: string
  pending: boolean
  onRestore: (path: string) => void
}) {
  const [path, setPath] = createSignal(() => props.path)
  const submit = (event: Event) => {
    event.preventDefault()
    props.onRestore(path())
  }
  return (
    <form class="mt-2 flex items-center gap-2 ps-11" onSubmit={submit}>
      <Input
        class="min-w-0 flex-1"
        value={path()}
        inputRef={element => queueMicrotask(() => element.focus())}
        onValueChange={setPath}
        inputProps={{ 'aria-label': `Restore path for ${props.path}` }}
      />
      <Button type="submit" size="sm" variant="solid" disabled={props.pending}>
        Restore here
      </Button>
    </form>
  )
}

import { createMemo, createSignal, For, Show } from 'solid-js'
import { Button, Checkbox, Collapsible, Dialog, Icon, Input, TreeIcon } from '@salplabs/ui'
import type { FileTreeEntry } from '../../app/utils/fileTree'
import { shallowEqual } from '../../app/utils/shallowEqual'
import type { Explorer } from '../runtime/explorer'

const PAGE_SIZE = 8

function DeleteItemLabel(props: Pick<Explorer, 'resolveIcon'> & { entry: FileTreeEntry }) {
  const appearance = createMemo(() => props.resolveIcon(props.entry.path, props.entry.kind), {
    equals: shallowEqual
  })
  const folders = createMemo(() => props.entry.path.split('/').slice(0, -1))
  return (
    <span class="flex min-w-0 items-start gap-2.5">
      <TreeIcon
        class="mt-0.5 shrink-0 text-[var(--salp-text-muted)]"
        name={appearance().icon}
        color={appearance().color}
      />
      <span class="block min-w-0 wrap-anywhere sm:flex sm:flex-wrap sm:items-baseline sm:gap-x-3">
        <span class="block text-sm font-medium text-[var(--salp-text-highlighted)]">
          {props.entry.name}
        </span>
        <Show when={folders().length}>
          <span class="block text-xs font-normal text-[var(--salp-text-muted)]">
            <For each={folders()}>
              {(folder, index) => (
                <>
                  <Show when={index() > 0}>
                    /<wbr />
                  </Show>
                  {folder}
                </>
              )}
            </For>
          </span>
        </Show>
      </span>
    </span>
  )
}

export function DeleteDialog(
  props: Pick<Explorer, 'deletion' | 'resolveIcon'> & {
    returnFocus: () => HTMLElement | undefined
  }
) {
  const dialog = () => props.deletion.dialog()
  const connectedCount = () => dialog().connected.length
  const selectedCount = () => dialog().selectedConnectedPaths.size
  const selectionSummary = () => `${selectedCount()} of ${connectedCount()} selected`
  const allSelected = () => selectedCount() === connectedCount()
  const moveCount = () => targets().length + selectedCount()
  const targets = createMemo(() => dialog().targets)
  // Other targets start over with these.
  const [query, setQuery] = createSignal(() => (targets(), ''))
  const [page, setPage] = createSignal(() => (targets(), 0))
  const [connectedOpen, setConnectedOpen] = createSignal(() => (targets(), false))
  let cancelButton: HTMLButtonElement | undefined

  const filtered = createMemo(() => {
    const term = query().trim().toLowerCase()
    return term
      ? dialog().connected.filter(file => file.path.toLowerCase().includes(term))
      : dialog().connected
  })
  const visibleFiles = createMemo(() =>
    filtered().slice(page() * PAGE_SIZE, (page() + 1) * PAGE_SIZE)
  )

  return (
    <Dialog
      open={dialog().open}
      onOpenChange={open => props.deletion.setOpen(open)}
      title="Move to Project Trash?"
      description="You can restore these items from Project Trash in Explorer."
      class="max-lg:z-[101]"
      initialFocus={() => cancelButton}
      returnFocus={props.returnFocus}
      hideClose
      footer={
        <div class="flex w-full flex-wrap justify-end gap-2">
          <Button
            ref={element => {
              cancelButton = element
            }}
            variant="ghost"
            disabled={dialog().pending}
            onClick={() => props.deletion.setOpen(false)}
          >
            Cancel
          </Button>
          <Button
            tone="danger"
            variant="solid"
            icon="trash-2"
            loading={dialog().pending}
            onClick={() => props.deletion.confirm()}
          >
            Move {moveCount()} {moveCount() === 1 ? 'item' : 'items'}
          </Button>
        </div>
      }
    >
      <div class="grid min-w-0 gap-5">
        <div>
          <Show when={connectedCount() > 0}>
            <p class="mb-2 text-sm font-medium text-[var(--salp-text-highlighted)]">
              Selected in Explorer
            </p>
          </Show>
          <ul
            aria-label="Selected in Explorer"
            class="max-h-28 divide-y divide-[var(--salp-border)] overflow-auto rounded-md border border-[var(--salp-border)]"
          >
            <For each={targets().slice(0, 100)} keyed={entry => entry.path}>
              {entry => (
                <li class="px-3 py-2">
                  <DeleteItemLabel resolveIcon={props.resolveIcon} entry={entry()} />
                </li>
              )}
            </For>
          </ul>
          <Show when={targets().length > 100}>
            <p class="mt-1.5 text-xs text-[var(--salp-text-muted)]">
              And {targets().length - 100} more selected in Explorer.
            </p>
          </Show>
        </div>
        <Show when={connectedCount() > 0}>
          <Collapsible
            ariaLabel={`Connected files, ${selectionSummary()}`}
            label={
              <span class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <span>Connected files</span>
                <span class="text-xs font-normal tabular-nums text-[var(--salp-text-muted)]">
                  {selectionSummary()}
                </span>
              </span>
            }
            open={connectedOpen()}
            onOpenChange={setConnectedOpen}
            padding="none"
            triggerClass="px-2"
            contentClass="grid min-w-0 gap-3 pt-1"
          >
            <p class="text-xs text-[var(--salp-text-muted)]">
              Other features may also use these files.
            </p>
            <Show when={connectedCount() > PAGE_SIZE}>
              <Input
                type="search"
                ariaLabel="Filter connected files"
                placeholder="Filter by name or path"
                leading={<Icon name="search" />}
                clearable
                clearLabel="Clear filter"
                inputProps={{ class: '[&::-webkit-search-cancel-button]:hidden' }}
                value={query()}
                onValueChange={value => {
                  setQuery(value)
                  setPage(0)
                }}
              />
            </Show>
            <div class="min-w-0 overflow-hidden rounded-md border border-[var(--salp-border)]">
              <div class="border-b border-[var(--salp-border)] bg-[var(--salp-surface-muted)] px-3 py-2">
                <Checkbox
                  label={query().trim() ? 'Select all connected files' : 'Select all'}
                  checked={allSelected()}
                  indeterminate={selectedCount() > 0 && !allSelected()}
                  disabled={dialog().pending}
                  onCheckedChange={checked => props.deletion.setConnected(checked)}
                />
              </div>
              <Show
                when={visibleFiles().length}
                fallback={
                  <p role="status" class="px-3 py-3 text-sm text-[var(--salp-text-muted)]">
                    No connected files match your filter.
                  </p>
                }
              >
                <ul
                  aria-label="Connected file options"
                  class="divide-y divide-[var(--salp-border)]"
                >
                  <For each={visibleFiles()} keyed={file => file.path}>
                    {file => (
                      <li class="px-3 py-1.5">
                        <Checkbox
                          label={
                            <>
                              <span class="sr-only">{file().path}</span>
                              <span aria-hidden="true">
                                <DeleteItemLabel resolveIcon={props.resolveIcon} entry={file()} />
                              </span>
                            </>
                          }
                          checked={dialog().selectedConnectedPaths.has(file().path)}
                          disabled={dialog().pending}
                          onCheckedChange={checked =>
                            props.deletion.setConnected(checked, file().path)
                          }
                        />
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              <Show when={filtered().length > PAGE_SIZE}>
                <div class="flex flex-wrap items-center justify-between gap-x-2 border-t border-[var(--salp-border)] px-2 py-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={page() === 0}
                    onClick={() => setPage(current => current - 1)}
                  >
                    Previous
                  </Button>
                  <span role="status" class="text-xs tabular-nums text-[var(--salp-text-muted)]">
                    {page() * PAGE_SIZE + 1}–{Math.min((page() + 1) * PAGE_SIZE, filtered().length)}{' '}
                    of {filtered().length}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={(page() + 1) * PAGE_SIZE >= filtered().length}
                    onClick={() => setPage(current => current + 1)}
                  >
                    Next
                  </Button>
                </div>
              </Show>
            </div>
          </Collapsible>
        </Show>
        <Show when={dialog().loading}>
          <p role="status" class="text-xs text-[var(--salp-text-muted)]">
            Finding connected files…
          </p>
        </Show>
        <Show when={dialog().error}>
          {error => (
            <p role="status" class="wrap-anywhere text-xs text-[var(--salp-text-muted)]">
              Could not find connected files. {error()}
            </p>
          )}
        </Show>
      </div>
    </Dialog>
  )
}

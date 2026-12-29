import { createEffect, createMemo, createSignal, onSettled, Show } from 'solid-js'
import {
  Badge,
  Button,
  CommandPalette,
  Dialog,
  Icon,
  SidebarNotice,
  Spinner,
  Switch,
  VirtualTree,
  prefersReducedMotion
} from '@salpland/ui'
import { VanillaPacksNotice } from '../vanillaPacks/VanillaPacksNotice'
import type { ExplorerVanillaImportEntry } from './contracts'
import type { SolidExplorerProps } from './types'

const statusLabels = { new: 'New', exists: 'Exists', unavailable: 'Skipped' } as const
const statusTones = { new: 'success', exists: 'warning', unavailable: 'default' } as const
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

export function VanillaImportDialog(
  props: SolidExplorerProps & { returnFocus: () => HTMLElement | undefined }
) {
  const state = () => props.state.vanillaImport
  const [query, setQuery] = createSignal('')
  createEffect(
    createMemo(() => [state()?.open, state()?.mode] as const, {
      equals: (before, next) => before.every((value, index) => value === next[index])
    }),
    ([open]) => {
      if (open) setQuery('')
    }
  )
  const group = () => state()?.mode === 'group'
  const items = createMemo(() => {
    const words = query().trim().toLowerCase().split(/\s+/).filter(Boolean)
    const pending = !!state()?.review.loading
    return (state()?.catalog.files ?? [])
      .filter(file => words.every(word => file.path.toLowerCase().includes(word)))
      .map(file => ({
        id: file.path,
        label: baseName(file.path),
        description: file.path,
        icon: group() ? 'boxes' : 'file',
        disabled: pending
      }))
  })
  const resolved = () => state()?.catalog.version
  const entries = () => state()?.review.entries ?? []
  const count = (status: ExplorerVanillaImportEntry['status']) =>
    entries().filter(entry => entry.status === status).length
  const writes = () => count('new') + (state()?.overwrite ? count('exists') : 0)
  const title = () => (group() ? 'Import Vanilla Feature Group' : 'Import Vanilla Files')
  let body: HTMLDivElement | undefined
  let flight: Animation | undefined
  let ghost: HTMLElement | undefined
  const clearFlight = () => {
    flight?.cancel()
    flight = undefined
    ghost?.remove()
    ghost = undefined
  }
  onSettled(() => clearFlight)
  const minimize = () => {
    const from = body?.closest<HTMLElement>('[role="dialog"]')
    const to = document.querySelector<HTMLElement>('[data-task-progress-dock]')
    if (
      state()?.pending &&
      from &&
      to &&
      !prefersReducedMotion() &&
      typeof from.animate === 'function'
    ) {
      clearFlight()
      const start = from.getBoundingClientRect(),
        end = to.getBoundingClientRect()
      ghost = from.cloneNode(true) as HTMLElement
      ghost.inert = true
      ghost.setAttribute('aria-hidden', 'true')
      ghost.removeAttribute('role')
      ghost.removeAttribute('id')
      for (const element of ghost.querySelectorAll('[id]')) element.removeAttribute('id')
      Object.assign(ghost.style, {
        position: 'fixed',
        left: `${start.x}px`,
        top: `${start.y}px`,
        width: `${start.width}px`,
        height: `${start.height}px`,
        margin: '0',
        transform: 'none',
        transformOrigin: 'top left',
        pointerEvents: 'none',
        zIndex: '9999'
      })
      document.body.append(ghost)
      flight = ghost.animate(
        [
          { transform: 'translate(0, 0) scale(1)', opacity: 0.9 },
          {
            transform: `translate(${end.x - start.x}px, ${end.y - start.y}px) scale(${Math.max(end.width, 96) / start.width}, ${Math.max(end.height, 24) / start.height})`,
            opacity: 0
          }
        ],
        { duration: 260, easing: 'cubic-bezier(0.2, 0, 0, 1)' }
      )
      const animation = flight
      const settle = () => {
        if (flight === animation) clearFlight()
      }
      void animation.finished.then(settle, settle)
    }
    props.commands.closeVanillaImport()
  }
  const close = (open: boolean) => {
    if (!open) minimize()
  }
  return (
    <>
      <CommandPalette
        open={!!state()?.open && state()?.stage === 'pick'}
        onOpenChange={close}
        title={title()}
        selectLabel={group() ? 'Review group' : 'Review'}
        description={
          resolved()
            ? `Minecraft ${resolved()!.version} (${resolved()!.edition}), as chosen in settings. Files are copied into this project's packs.`
            : 'Choose a vanilla file to copy into this project.'
        }
        placeholder={group() ? 'Search vanilla definitions…' : 'Search vanilla files…'}
        query={query()}
        onQueryChange={setQuery}
        items={items()}
        loading={state()?.catalog.loading}
        error={state()?.catalog.error}
        closeOnSelect={false}
        onSelect={path => props.commands.selectVanillaImport(path)}
        emptyText="No vanilla files match your search."
        emptyContent={
          state()?.catalog.missing ? (
            <VanillaPacksNotice
              state={state()!.packs.state}
              canDownload={state()!.packs.canDownload}
              purpose="to import its files"
              onRequest={() => props.commands.requestVanillaPacks()}
            />
          ) : undefined
        }
        filters={
          <Show when={state()?.catalog.error}>
            <Button
              size="xs"
              variant="ghost"
              icon="refresh-cw"
              onClick={() => props.commands.retryVanillaImport()}
            >
              Retry
            </Button>
          </Show>
        }
      />
      <Dialog
        open={!!state()?.open && state()?.stage === 'review'}
        onOpenChange={close}
        title={title()}
        description={state()?.selection ?? undefined}
        size="lg"
        returnFocus={props.returnFocus}
        closeLabel={state()?.pending ? 'Continue in background' : 'Close dialog'}
        footer={
          <div class="flex w-full items-center justify-between gap-2">
            <Button
              variant="ghost"
              icon="arrow-left"
              disabled={state()?.pending}
              onClick={() => props.commands.backVanillaImport()}
            >
              Back
            </Button>
            <div class="flex gap-2">
              <Button variant="ghost" onClick={minimize}>
                {state()?.pending ? 'Continue in background' : 'Cancel'}
              </Button>
              <Button
                variant="solid"
                tone="primary"
                icon="download"
                loading={state()?.pending}
                disabled={state()?.review.loading || !!state()?.review.error || writes() === 0}
                onClick={() => props.commands.confirmVanillaImport()}
              >
                {writes() === 1 ? 'Import 1 file' : `Import ${writes()} files`}
              </Button>
            </div>
          </div>
        }
      >
        <div
          ref={element => {
            body = element
          }}
          class="space-y-3"
        >
          <Show when={state()?.pending}>
            <SidebarNotice>
              Importing files. You can close this dialog and follow progress in the footer.
            </SidebarNotice>
          </Show>
          <Show when={state()?.review.loading}>
            <p class="flex items-center gap-2 text-sm text-[var(--salp-text-muted)]">
              <Spinner size="sm" />
              {group() ? 'Finding connected files…' : 'Checking the project…'}
            </p>
          </Show>
          <Show when={state()?.review.error}>
            {error => (
              <SidebarNotice tone="danger">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="min-w-0 flex-1">{error()}</span>
                  <Button
                    size="sm"
                    icon="refresh-cw"
                    onClick={() => props.commands.retryVanillaImport()}
                  >
                    Retry
                  </Button>
                </div>
              </SidebarNotice>
            )}
          </Show>
          <Show when={state()?.error}>
            {error => <SidebarNotice tone="danger">{error()}</SidebarNotice>}
          </Show>
          <Show when={entries().length}>
            <VirtualTree
              items={entries()}
              itemKey={entry => entry.source}
              label="Files to import"
              rowHeight={44}
              class="h-72"
              isSelectable={() => false}
              rowTooltip={entry => entry.path ?? entry.source}
              renderRow={row => (
                <div
                  class="flex min-w-0 flex-1 items-center gap-2 text-sm"
                  data-status={row.item.status}
                >
                  <Icon
                    name={row.item.status === 'unavailable' ? 'circle-slash' : 'file'}
                    size={16}
                  />
                  <span class="min-w-0 flex-1 truncate">
                    {row.item.path ?? row.item.source}
                    <Show when={row.item.reason}>
                      <span class="block truncate text-xs text-[var(--salp-text-muted)]">
                        {row.item.reason}
                      </span>
                    </Show>
                  </span>
                  <Badge
                    size="sm"
                    tone={
                      row.item.status === 'exists' && state()?.overwrite
                        ? 'danger'
                        : statusTones[row.item.status]
                    }
                  >
                    {row.item.status === 'exists' && state()?.overwrite
                      ? 'Replace'
                      : statusLabels[row.item.status]}
                  </Badge>
                </div>
              )}
            />
          </Show>
          <Show when={count('exists')}>
            <div class="flex items-center justify-between gap-3 rounded border border-[var(--salp-divider-color)] px-3 py-2">
              <span class="text-sm">
                {state()?.overwrite
                  ? `${count('exists')} existing ${count('exists') === 1 ? 'file' : 'files'} will be replaced.`
                  : count('exists') === 1
                    ? '1 file already exists and is kept.'
                    : `${count('exists')} files already exist and are kept.`}
                <span class="block text-xs text-[var(--salp-text-muted)]">
                  {state()?.overwrite
                    ? 'Turn off to keep your files.'
                    : 'Turn on to replace them with the vanilla version.'}
                </span>
              </span>
              <Switch
                ariaLabel="Replace existing files"
                checked={!!state()?.overwrite}
                disabled={state()?.pending}
                onCheckedChange={checked => props.commands.setVanillaImportOverwrite(checked)}
              />
            </div>
          </Show>
        </div>
      </Dialog>
    </>
  )
}

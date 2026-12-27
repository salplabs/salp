import { For, onSettled, Show } from 'solid-js'
import {
  Button,
  Empty,
  formatFileSize,
  Icon,
  SettingGroup,
  SettingRow,
  SidebarNotice,
  Spinner,
  TooltipArea
} from '@salpland/ui'
import { VanillaPacksNotice } from '../vanillaPacks/VanillaPacksNotice'
import type { SettingsCommands, VanillaSettingsSnapshot } from './contracts'

type RowProps = { highlighted?: string | null; query?: string }

/**
 * The release the edition and version settings select, and the one way to
 * install another: the shared vanilla packs state and download dialog.
 */
export function VanillaInstalledRow(
  props: RowProps & { state: VanillaSettingsSnapshot; commands: SettingsCommands['vanilla'] }
) {
  onSettled(() => {
    props.commands.loadReleases()
    props.commands.loadStorage(['vanilla'])
  })
  const packs = () => props.state.packs
  const installed = () => {
    const { status, install } = packs().state
    return status.kind === 'installed' && install.kind === 'idle' ? status.version : null
  }
  /** Another installed release stands in for the one the settings choose. */
  const fallback = () => {
    const { status } = packs().state
    return status.kind === 'installed' && !!status.fallback
  }
  const size = (version: string) =>
    props.state.storage.entries.find(entry => entry.area === 'vanilla' && entry.version === version)
      ?.bytes
  return (
    <SettingRow
      data-setting="vanilla-resolved"
      label="Installed release"
      description="Used to browse, preview and copy vanilla files, and by Create Feature."
      query={props.query}
      highlighted={props.highlighted === 'vanilla-resolved'}
    >
      <div class="w-full max-w-md">
        <Show
          when={installed()}
          fallback={
            <VanillaPacksNotice
              variant="banner"
              state={packs().state}
              canDownload={packs().canDownload}
              onRequest={() => props.commands.request()}
              onRefresh={() => props.commands.refresh()}
            />
          }
        >
          {version => (
            <div class="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--salp-divider-color)] bg-[var(--salp-surface)] px-3 py-2">
              <Icon
                name="i-mdi-minecraft"
                size={18}
                class="shrink-0 text-[var(--salp-text-muted)]"
              />
              <div class="min-w-40 flex-1">
                <p class="text-sm font-medium text-[var(--salp-text-highlighted)]">
                  Minecraft {version().version}
                </p>
                <TooltipArea
                  content={version().revision}
                  class="text-xs text-[var(--salp-text-muted)]"
                >
                  {version().edition === 'preview' ? 'Preview' : 'Stable'}
                  {size(version().version) ? ` · ${formatFileSize(size(version().version)!)}` : ''}
                  {fallback() ? ' · In use until the chosen release is installed' : ' · Installed'}
                </TooltipArea>
              </div>
              <Button
                size="sm"
                variant="outline"
                icon="download"
                onClick={() => props.commands.request()}
              >
                Install another…
              </Button>
            </div>
          )}
        </Show>
        <Show when={props.state.releases.error}>
          {error => (
            <p class="mt-2 flex flex-wrap items-center gap-2 text-xs text-[var(--salp-text-muted)]">
              <span>Release list unavailable: {error()}</span>
              <Button
                size="xs"
                variant="ghost"
                icon="refresh-cw"
                onClick={() => props.commands.loadReleases()}
              >
                Retry
              </Button>
            </p>
          )}
        </Show>
      </div>
    </SettingRow>
  )
}

export function DownloadsLinkRow(
  props: RowProps & { id: string; label: string; description: string; open(): void }
) {
  return (
    <SettingRow
      data-setting={props.id}
      label={props.label}
      description={props.description}
      query={props.query}
      highlighted={props.highlighted === props.id}
    >
      <Button
        size="sm"
        variant="outline"
        trailingIcon="arrow-right"
        aria-label={`Manage ${props.label.toLowerCase()}`}
        onClick={() => props.open()}
      >
        Manage
      </Button>
    </SettingRow>
  )
}

type StorageRow = VanillaSettingsSnapshot['storage']['entries'][number]

const rowLabel = (entry: StorageRow) => {
  const area = entry.areaLabel
  return area && area !== entry.label ? `${area} · ${entry.label}` : entry.label
}

const rowDescription = (entry: StorageRow) =>
  [
    formatFileSize(entry.bytes),
    entry.files === undefined ? null : `${entry.files} ${entry.files === 1 ? 'file' : 'files'}`,
    entry.removable === false
      ? 'Salp needs these to keep working'
      : entry.inUse
        ? 'In use; stop the server to remove'
        : entry.rebuildable === false
          ? 'Removing deletes these files for good'
          : null
  ]
    .filter(Boolean)
    .join(' · ')

/**
 * Everything Salp keeps for itself, one row per area of `STORAGE_AREAS` (or
 * per partition): caches and data on this device and in this browser, and the
 * open project's `salp/.local/` directory.
 */
export function StorageSettings(props: {
  state: VanillaSettingsSnapshot
  commands: SettingsCommands['vanilla']
}) {
  onSettled(() => {
    props.commands.loadStorage()
  })
  const storage = () => props.state.storage
  const removing = (id: string) => storage().removing.includes(id)
  const groups = () =>
    [
      {
        id: 'storage-device',
        title: 'This device',
        icon: 'hard-drive',
        empty: 'Nothing stored yet',
        hint: 'Vanilla packs, servers and Script API types appear here once downloaded.',
        entries: storage().entries.filter(entry => entry.scope !== 'project')
      },
      {
        id: 'storage-project',
        title: 'This project',
        icon: 'folder',
        empty: 'Nothing in salp/.local yet',
        hint: 'Build caches and deleted files appear here once Salp keeps them.',
        entries: storage().entries.filter(entry => entry.scope === 'project')
      }
      // Browser projects are not listed: an empty group would claim `salp/.local` is empty.
    ].filter(
      group => group.id === 'storage-device' || storage().projectListed || group.entries.length > 0
    )
  return (
    <div class="space-y-6">
      <Show when={storage().error}>
        {error => (
          <SidebarNotice tone="danger">
            <div class="flex flex-wrap items-center gap-2">
              <span class="min-w-0 flex-1">{error()}</span>
              <Button size="sm" icon="refresh-cw" onClick={() => props.commands.loadStorage()}>
                Retry
              </Button>
            </div>
          </SidebarNotice>
        )}
      </Show>
      <For each={groups()} keyed={group => group.id}>
        {group => (
          <SettingGroup
            data-setting={group().id}
            title={group().title}
            icon={group().icon}
            description={
              group().entries.length
                ? `${group().entries.length} ${group().entries.length === 1 ? 'item' : 'items'} · ${formatFileSize(group().entries.reduce((sum, entry) => sum + entry.bytes, 0))}`
                : undefined
            }
            actions={
              <Button
                size="xs"
                variant="ghost"
                icon="refresh-cw"
                loading={storage().loading}
                onClick={() => props.commands.loadStorage()}
              >
                Refresh
              </Button>
            }
          >
            <Show
              when={group().entries.length}
              fallback={
                <Show
                  when={storage().loaded && !storage().loading}
                  fallback={
                    <p class="flex items-center gap-2 px-1 py-2 text-xs text-[var(--salp-text-muted)]">
                      <Spinner size="sm" />
                      Loading storage…
                    </p>
                  }
                >
                  <Empty icon="hard-drive" title={group().empty} description={group().hint} />
                </Show>
              }
            >
              <For each={group().entries} keyed={entry => entry.id}>
                {entry => (
                  <SettingRow
                    data-storage-entry={entry().id}
                    label={rowLabel(entry())}
                    description={rowDescription(entry())}
                  >
                    <Show when={entry().removable !== false}>
                      <Button
                        size="sm"
                        variant="outline"
                        tone="danger"
                        icon="trash-2"
                        loading={removing(entry().id)}
                        disabled={removing(entry().id) || entry().inUse}
                        aria-label={`Remove ${rowLabel(entry())}`}
                        onClick={() => props.commands.removeStorage(entry().id)}
                      >
                        Remove
                      </Button>
                    </Show>
                  </SettingRow>
                )}
              </For>
            </Show>
          </SettingGroup>
        )}
      </For>
    </div>
  )
}

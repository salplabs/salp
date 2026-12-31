import { createMemo, createSignal, onSettled, Show } from 'solid-js'
import {
  Button,
  Dialog,
  FilePicker,
  formatFileSize,
  Icon,
  Select,
  SidebarNotice
} from '@salplabs/ui'
import type { MinecraftEdition, VanillaRelease } from '@salplabs/ide-runtime/protocol'
import type { VanillaDownloadRequest } from '~/shared/vanillaPacks'
import { createOnlineStatus } from './VanillaPacksNotice'

const editions = [
  { value: 'stable', label: 'Stable' },
  { value: 'preview', label: 'Preview' }
]
const RELEASES_PAGE = 'https://github.com/Mojang/bedrock-samples/releases'

/**
 * Answers the one open vanilla packs request: which release to install,
 * starting from the one in settings. Browsers cannot fetch the archive
 * themselves: they link to it and install the ZIP the person picks.
 */
export function VanillaDownloadDialog(props: {
  request: VanillaDownloadRequest | null
  /** Overrides the browser's network status, for snapshots. */
  online?: boolean
}) {
  return (
    <Show when={props.request} keyed>
      {request => <Question request={request} online={props.online} />}
    </Show>
  )
}

function Question(props: { request: VanillaDownloadRequest; online?: boolean }) {
  const browserOnline = createOnlineStatus()
  const online = () => props.online ?? browserOnline()
  const [edition, setEdition] = createSignal<MinecraftEdition>(props.request.initial.edition)
  /** Empty for the newest release on the edition. */
  const [version, setVersion] = createSignal(props.request.initial.version ?? '')
  const [releases, setReleases] = createSignal<{
    loading: boolean
    error: string | null
    entries: readonly VanillaRelease[]
  }>({ loading: true, error: null, entries: [] })
  const [rejected, setRejected] = createSignal<string | null>(null)
  let active = true
  async function load() {
    setReleases(current => ({ ...current, loading: true, error: null }))
    try {
      const entries = await props.request.releases()
      if (active) setReleases({ loading: false, error: null, entries })
    } catch (cause) {
      if (active)
        setReleases(current => ({
          ...current,
          loading: false,
          error: cause instanceof Error ? cause.message : String(cause)
        }))
    }
  }
  onSettled(() => {
    void load()
    return () => {
      active = false
    }
  })
  const listed = createMemo(() => releases().entries.filter(entry => entry.edition === edition()))
  const selected = () =>
    version() ? listed().find(entry => entry.version === version()) : listed()[0]
  const options = createMemo(() => [
    { value: '', label: listed()[0] ? `Latest (${listed()[0]!.version})` : 'Latest' },
    ...listed().map(entry => ({ value: entry.version, label: entry.version })),
    ...(version() && !listed().some(entry => entry.version === version())
      ? [{ value: version(), label: version() }]
      : [])
  ])
  const download = () => props.request.canDownload && online()
  const zip = (tone?: 'primary') => (
    <FilePicker
      label="Install ZIP…"
      icon="file-archive"
      tone={tone}
      variant={tone ? undefined : 'ghost'}
      accept={['.zip']}
      // The service's limit; checking it here avoids reading a larger file into memory.
      maxSize={props.request.maxArchiveBytes() ?? undefined}
      droppable
      onFile={file => props.request.installFile(file)}
      onReject={setRejected}
    />
  )
  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open) props.request.cancel()
      }}
      title="Install vanilla packs"
      description="Minecraft's behavior and resource packs, to browse, preview and copy from. Once installed, the release you pick becomes the one in settings."
      size="sm"
      footer={
        <div class="flex w-full flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => props.request.cancel()}>
            Cancel
          </Button>
          <Show when={download()} fallback={zip('primary')}>
            {zip()}
            <Button
              tone="primary"
              icon="download"
              disabled={!selected() && !version()}
              onClick={() =>
                props.request.download({ edition: edition(), version: version() || null })
              }
            >
              Download
            </Button>
          </Show>
        </div>
      }
    >
      <div class="space-y-3" data-vanilla-download>
        <div class="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 text-sm">
          <span class="text-[var(--salp-text-muted)]">Edition</span>
          <Select
            ariaLabel="Edition"
            size="sm"
            options={editions}
            value={edition()}
            onValueChange={value => {
              if (!value) return
              setEdition(value as MinecraftEdition)
              setVersion('')
            }}
          />
          <span class="text-[var(--salp-text-muted)]">Release</span>
          <Select
            ariaLabel="Release"
            size="sm"
            options={options()}
            value={version()}
            disabled={releases().loading && !listed().length}
            onValueChange={value => {
              if (value !== null) setVersion(value)
            }}
          />
        </div>
        <Show when={selected()}>
          {release => (
            <p class="flex items-center gap-2 text-xs text-[var(--salp-text-muted)]">
              <Icon name="i-mdi-minecraft" size={14} />
              Minecraft {release().version} · {formatFileSize(release().bytes)}
            </p>
          )}
        </Show>
        <Show when={!online()}>
          <SidebarNotice tone="warning">
            You are offline. Install a release ZIP you already downloaded, or connect to download
            one.
          </SidebarNotice>
        </Show>
        <Show when={online() && releases().error}>
          {error => (
            <SidebarNotice tone="danger">
              <div class="flex flex-wrap items-center gap-2">
                <span class="min-w-0 flex-1">{error()}</span>
                <Button size="sm" icon="refresh-cw" onClick={() => void load()}>
                  Retry
                </Button>
              </div>
            </SidebarNotice>
          )}
        </Show>
        <Show when={!props.request.canDownload}>
          <ol class="list-inside list-decimal space-y-1 text-xs text-[var(--salp-text-muted)]">
            <li>
              <a
                href={selected()?.downloadUrl ?? RELEASES_PAGE}
                target="_blank"
                rel="noopener noreferrer"
                class="font-medium text-[var(--salp-text-highlighted)] underline"
              >
                Download the release ZIP
              </a>{' '}
              from GitHub. Your browser cannot download it for Salp.
            </li>
            <li>Choose Install ZIP and pick the downloaded file.</li>
          </ol>
        </Show>
        <Show when={rejected()}>
          {message => (
            <p role="alert" class="text-xs text-[var(--salp-danger)]">
              {message()}
            </p>
          )}
        </Show>
      </div>
    </Dialog>
  )
}

import {
  createSignal,
  createMemo,
  createEffect,
  onCleanup,
  Match,
  Show,
  Switch,
  untrack
} from 'solid-js'
import {
  Alert,
  Button,
  Empty,
  FileView,
  Icon,
  Select,
  SidebarNotice,
  SidebarView,
  TreeContextMenu,
  type FileViewEntry,
  type MenuItem
} from '@salpland/ui'
import type { useResources, useSettings } from '@salpland/ide-extension-api'

function entryAppearance(entry: FileViewEntry) {
  if (entry.path === 'behavior_pack') return { label: 'Behavior pack', icon: 'boxes' }
  if (entry.path === 'resource_pack') return { label: 'Resource pack', icon: 'palette' }
  if (entry.kind === 'directory') return {}
  if (/\.(png|jpg|jpeg|tga)$/i.test(entry.name)) return { icon: 'image' }
  if (/\.(ogg|wav|fsb)$/i.test(entry.name)) return { icon: 'music' }
  if (entry.name.endsWith('.json')) return { icon: 'file-json' }
  return {}
}

export default function VanillaExplorer(props: {
  resources: ReturnType<typeof useResources>
  settings: ReturnType<typeof useSettings>
}) {
  const [packs, setPacks] = createSignal<Array<{ id: string; label: string }>>([])
  const [selected, setSelected] = createSignal('')
  const [files, setFiles] = createSignal<Array<{ path: string }> | null>(null)
  const [selection, setSelection] = createSignal<readonly string[]>([])
  const [busy, setBusy] = createSignal(true)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [actionError, setActionError] = createSignal<{ title: string; message: string } | null>(
    null
  )
  const [importing, setImporting] = createSignal(false)
  const [groups, setGroups] = createSignal<MenuItem[][]>([])
  const installed = createMemo(
    () => (props.resources.packsStatus?.() ?? 'installed') === 'installed'
  )
  let generation = 0
  let active = true
  let importPending = false
  onCleanup(() => {
    active = false
    generation++
  })

  const setup = () => {
    props.settings.open({ section: 'vanilla', setting: 'vanillaVersion' })
  }

  async function load(packId?: string) {
    const request = ++generation
    const current = () => active && request === generation
    const previousPack = untrack(selected)
    setBusy(true)
    setLoadError(null)
    setGroups([])
    try {
      let nextPack = packId
      if (nextPack === undefined) {
        const result = await props.resources.listPacks()
        if (!current()) return
        setPacks(result)
        nextPack = result.some(pack => pack.id === previousPack)
          ? previousPack
          : (result[0]?.id ?? '')
      }

      if (nextPack !== previousPack) {
        setSelected(nextPack)
        setFiles(null)
        setSelection([])
        setActionError(null)
      }
      const result = nextPack ? await props.resources.listFiles(nextPack) : []
      if (!current()) return
      setFiles(result)
    } catch (cause) {
      if (current()) setLoadError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (current()) setBusy(false)
    }
  }

  const entries = createMemo(() =>
    (files() ?? []).map(file => ({
      path: file.path,
      name: file.path.slice(file.path.lastIndexOf('/') + 1),
      kind: 'file' as const
    }))
  )

  function fileTargets(paths: readonly string[]) {
    if (!paths.length) return []
    const targets = new Set(paths)
    return entries().flatMap(({ path }) => {
      if (targets.has(path)) return [path]
      for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) {
        if (targets.has(path.slice(0, end))) return [path]
      }
      return []
    })
  }
  const selectedFiles = createMemo(() => fileTargets(selection()))

  async function act(pack: string, paths: string[], kind: 'open' | 'import') {
    if (busy() || !paths.length || (kind === 'import' && importPending)) return
    const request = generation
    setActionError(null)
    try {
      if (kind === 'open') {
        await props.resources.openFile(pack, paths[0]!)
      } else {
        importPending = true
        setImporting(true)
        if (props.resources.importFiles) await props.resources.importFiles(pack, paths)
        else if (paths.length === 1) await props.resources.importFile(pack, paths[0]!)
        else throw new Error('This host supports importing one file at a time.')
      }
    } catch (cause) {
      if (active && request === generation) {
        setActionError({
          title: kind === 'open' ? 'Could not open file' : 'Could not import files',
          message: cause instanceof Error ? cause.message : String(cause)
        })
      }
    } finally {
      if (kind === 'import') {
        importPending = false
        if (active) setImporting(false)
      }
    }
  }

  createEffect(installed, ready => {
    if (ready) void load()
    else generation++
  })

  return (
    <SidebarView
      title="Vanilla packs"
      icon="i-mdi-minecraft"
      busy={installed() && busy()}
      actions={
        installed() && (busy() || packs().length || loadError())
          ? [
              { id: 'setup', label: 'Settings', icon: 'settings', run: setup },
              {
                id: 'refresh',
                label: 'Refresh',
                icon: 'refresh-cw',
                loading: busy(),
                run: () => load()
              }
            ]
          : []
      }
      footer={
        <Show when={installed() && selected() && files()?.length}>
          {total => (
            <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
              <div class="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-[var(--salp-text-muted)]">
                <span class="inline-flex items-center gap-1.5">
                  <Icon name="lock" size={12} />
                  Read-only
                </span>
                <span role="status" class="tabular-nums">
                  {selectedFiles().length
                    ? `${selectedFiles().length.toLocaleString()} selected`
                    : `${total().toLocaleString()} ${total() === 1 ? 'file' : 'files'}`}
                </span>
              </div>
              <Show when={selectedFiles().length}>
                <Button
                  size="sm"
                  tone="primary"
                  icon="download"
                  disabled={busy()}
                  loading={importing()}
                  onClick={() => void act(selected(), selectedFiles(), 'import')}
                >
                  Import selected
                </Button>
              </Show>
            </div>
          )}
        </Show>
      }
    >
      <Switch>
        <Match when={!installed()}>
          {props.resources.PacksNotice?.({
            purpose: 'to browse and import vanilla files'
          })}
        </Match>
        <Match when={installed()}>
          <Show when={loadError()}>
            {message => (
              <SidebarNotice
                tone="danger"
                actions={
                  <Button class="mt-2" size="sm" variant="outline" onClick={() => void load()}>
                    Retry
                  </Button>
                }
              >
                <p class="font-medium text-[var(--salp-text-highlighted)]">
                  Could not load vanilla files
                </p>
                {message()}
              </SidebarNotice>
            )}
          </Show>
          <Show when={actionError()}>
            {error => (
              <Alert
                tone="danger"
                variant="subtle"
                class="mx-2 mt-2 shrink-0"
                title={error().title}
                description={error().message}
                onClose={() => setActionError(null)}
              />
            )}
          </Show>
          <Switch>
            <Match when={selected()}>
              <div class="shrink-0 bg-[var(--salp-surface-muted)] px-3 pt-2.5 pb-1">
                <Show
                  when={packs().length > 1}
                  fallback={
                    <div class="flex min-w-0 items-center gap-2 text-xs">
                      <Icon
                        name="package"
                        size={14}
                        class="shrink-0 text-[var(--salp-text-muted)]"
                      />
                      <span
                        class="min-w-0 truncate font-medium text-[var(--salp-text-highlighted)]"
                        title={packs()[0]?.label}
                      >
                        {packs()[0]?.label}
                      </span>
                    </div>
                  }
                >
                  <Select
                    ariaLabel="Installed vanilla release"
                    class="w-full"
                    size="sm"
                    leading={<Icon name="package" size={14} />}
                    options={packs().map(pack => ({ value: pack.id, label: pack.label }))}
                    value={selected()}
                    disabled={busy()}
                    onValueChange={value => {
                      if (value) void load(value)
                    }}
                  />
                </Show>
              </div>
              <TreeContextMenu groups={groups()} ariaLabel="Vanilla file actions">
                <FileView
                  entries={entries()}
                  label="Vanilla file explorer"
                  searchLabel="Search vanilla files"
                  busy={busy()}
                  empty={
                    <Switch>
                      <Match when={busy()}>
                        <SidebarNotice icon="loader-circle">Loading files…</SidebarNotice>
                      </Match>
                      <Match when={files()}>
                        <Empty
                          variant="sidebar"
                          icon="folder-open"
                          title="No files in this release"
                          role="status"
                        />
                      </Match>
                    </Switch>
                  }
                  appearance={entryAppearance}
                  selection={selection()}
                  onSelectionChange={setSelection}
                  onOpen={file => void act(selected(), [file.path], 'open')}
                  onContextMenu={(event, row, selectedRows) => {
                    if (!row || busy()) {
                      setGroups([])
                      event.stopPropagation()
                      return
                    }
                    const paths = selectedRows.some(item => item.path === row.path)
                      ? selectedRows.map(item => item.path)
                      : [row.path]
                    const targets = fileTargets(paths)
                    const pack = selected()
                    const items: MenuItem[] = []
                    if (row.kind === 'file') {
                      items.push({
                        id: 'open',
                        label: 'Open file',
                        iconName: 'file',
                        onSelect: () => void act(pack, [row.path], 'open')
                      })
                    }
                    items.push({
                      id: 'import',
                      label:
                        targets.length === 1 ? 'Import file' : `Import ${targets.length} files`,
                      iconName: 'download',
                      disabled: importPending,
                      onSelect: () => void act(pack, targets, 'import')
                    })
                    setGroups([items])
                  }}
                />
              </TreeContextMenu>
            </Match>
            <Match when={busy()}>
              <SidebarNotice icon="loader-circle">Finding installed releases…</SidebarNotice>
            </Match>
            <Match when={!loadError()}>
              <Empty
                variant="sidebar"
                icon="package"
                title="No vanilla packs installed"
                description="Choose a Minecraft release in Vanilla Packs settings."
                actions={
                  <Button size="sm" icon="settings" onClick={setup}>
                    Open settings
                  </Button>
                }
              />
            </Match>
          </Switch>
        </Match>
      </Switch>
    </SidebarView>
  )
}

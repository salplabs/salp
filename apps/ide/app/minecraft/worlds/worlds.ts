import { createEffect, createMemo, createSignal, createStore, onCleanup } from '@solidjs/signals'
import { createGenerationGate } from '@salplabs/task-queue'
import { listConfiguredWorlds, openMinecraftWorld } from '@salplabs/ide-runtime/browser'
import type {
  BdsWorlds,
  WorldEntry,
  WorldsList,
  WorldSyncDirection
} from '@salplabs/ide-runtime/protocol'
import { writeClipboardText } from '@salplabs/ui'
import { useAppPrefs } from '~/settings/useAppPrefs'
import type { PanelProject } from '~/shell/sidebar/sidebarHost'
import type { ExplorerHost } from '~/workbench/explorer/explorerHost'
import type { TemplateExportTarget } from '~/builds/templateExport'
import { projectWorldOrder } from './playableWorlds'
import { syncActionLabel } from './worldSync'
import { projectRelativeDocumentPath } from '~/workbench/editor/documentIdentity'
import { createPanelDraft } from '~/shell/sidebar/draft'
import { usePanelOwner, type PanelDependencies } from '~/shell/sidebar/owner'

type WorldLocation = 'project' | 'minecraft' | 'server'
export type WorldRow = Pick<WorldEntry, 'name' | 'path' | 'edition' | 'belongsToProject'> & {
  key: string
  location: WorldLocation
  /** Installed worlds are known by the name Minecraft shows, not by their folder. */
  title: string
  subtitle: string
  /** The world that the server opens. */
  active?: boolean
}
export type WorldAction =
  | 'open'
  | 'reveal'
  | 'revealExplorer'
  | 'push'
  | 'pull'
  | 'export'
  | 'template'
  | 'delete'
  | 'pushServer'

type Listing = WorldsList & { server: BdsWorlds | null }

const desktop = () => import('@salplabs/ide-runtime/desktop')
const ICONS = [
  ['world_icon.jpeg', 'image/jpeg'],
  ['world_icon.png', 'image/png']
] as const

/** A world's picture, or null without one; a tile stands in for it. */
async function loadIcon(
  { fs, projectPath }: Pick<WorldsHost, 'fs' | 'projectPath'>,
  path: string
): Promise<Blob | null> {
  try {
    if (projectPath) {
      const icon = await (await desktop()).loadNativeWorldIcon(projectPath, path)
      return icon && new Blob([icon.bytes as BlobPart], { type: icon.mime })
    }
    for (const [name, type] of ICONS)
      if (await fs?.exists(`${path}/${name}`))
        return new Blob([(await fs!.readBytes(`${path}/${name}`)) as BlobPart], { type })
  } catch {
    // An unreadable picture is a missing one.
  }
  return null
}

export type Worlds = ReturnType<typeof createWorlds>

/** What the World Explorer reads and does: worlds of the project, of Minecraft and of the server. */
export function createWorlds(options: PanelDependencies<WorldsHost> & { active: () => boolean }) {
  const { host } = options
  const owner = usePanelOwner(options)
  const revision = owner.revision
  const { worldSyncBackup } = useAppPrefs()
  const [draft, update] = createPanelDraft(host, 'worlds', { filter: '' })
  // Another project starts over with these.
  const [listing, setListing] = createSignal<Listing | null>(() => (revision(), null))
  const [loading, setLoading] = createSignal(() => (revision(), false))
  const [error, setError] = createSignal<string | null>(() => (revision(), null))
  const [showAll, setShowAll] = createSignal(() => (revision(), false))
  const [busy, setBusy] = createSignal(() => (revision(), false))
  const [previews, setPreviews] = createStore<Record<string, string>>({})

  const onDesktop = () => host.runtimeKind === 'tauri'
  const available = createMemo(() => (onDesktop() ? !!host.projectPath : !!host.fs))
  const serverAvailable = createMemo(() => onDesktop() && !!host.projectPath)
  const canSync = createMemo(() => onDesktop() && !!listing()?.minecraftRoots.length)
  const relative = (path: string) =>
    host.projectPath ? projectRelativeDocumentPath(path, host.projectPath) : path

  const worlds = createMemo(() => {
    const list = listing()
    const rows = (location: 'project' | 'minecraft', worlds: readonly WorldEntry[] = []) =>
      worlds
        .map(({ name, displayName, edition, path, belongsToProject }): WorldRow => ({
          key: `${location}:${path}`,
          location,
          name,
          title: displayName ?? name,
          edition,
          belongsToProject,
          path,
          subtitle: location === 'project' ? relative(path) : (path.split(/[\\/]/).at(-1) ?? path)
        }))
        .sort(
          (left, right) => projectWorldOrder(left, right) || left.title.localeCompare(right.title)
        )
    return {
      project: rows('project', list?.projectWorlds),
      minecraft: rows('minecraft', list?.minecraftWorlds),
      server: (list?.server?.worlds ?? []).map(({ name, displayName, path, active }): WorldRow => ({
        key: `server:${path}`,
        location: 'server',
        name,
        title: name,
        path,
        active,
        subtitle:
          [active ? 'Server world' : null, displayName].filter(Boolean).join(' · ') ||
          'Dedicated server'
      }))
    } satisfies Record<WorldLocation, WorldRow[]>
  })
  const projectMatches = createMemo(() =>
    worlds().minecraft.filter(world => world.belongsToProject)
  )
  const canFilter = createMemo(
    () => projectMatches().length > 0 && projectMatches().length < worlds().minecraft.length
  )
  const rows = createMemo(() => {
    const query = draft.filter.toLowerCase()
    const all = worlds()
    if (!query) return canFilter() && !showAll() ? { ...all, minecraft: projectMatches() } : all
    const matching = (rows: WorldRow[]) =>
      rows.filter(({ name, title }) => `${name}\n${title}`.toLowerCase().includes(query))
    return {
      project: matching(all.project),
      minecraft: matching(all.minecraft),
      server: matching(all.server)
    }
  })
  const total = () => worlds().project.length + worlds().minecraft.length + worlds().server.length

  /** Shows a world's picture, or none. Each one is freed when another takes its place. */
  const show = (path: string, picture: Blob | null) =>
    setPreviews(previews => {
      if (previews[path]) URL.revokeObjectURL(previews[path])
      if (picture) previews[path] = URL.createObjectURL(picture)
      else delete previews[path]
    })
  const keepPreviews = (paths: readonly string[]) => {
    const kept = new Set(paths)
    for (const path of Object.keys(previews)) if (!kept.has(path)) show(path, null)
  }

  const lists = createGenerationGate()
  async function list({ fs, projectPath }: Pick<WorldsHost, 'fs' | 'projectPath'>) {
    if (!projectPath) {
      const projectWorlds = await listConfiguredWorlds(fs!)
      return { projectWorlds, minecraftWorlds: [], minecraftRoots: [], server: null }
    }
    const native = await desktop()
    const [installed, projectWorlds, server] = await Promise.all([
      native.listNativeWorlds(projectPath),
      listConfiguredWorlds(projectPath),
      native.nativeBdsServer.worlds(projectPath).catch(() => null)
    ])
    return { ...installed, projectWorlds, server }
  }
  async function reload() {
    const token = lists.bump()
    const admission = owner.capture()
    const current = () => lists.isCurrent(token) && admission.current()
    setError(null)
    if (!available()) {
      setListing(null)
      setLoading(false)
      keepPreviews([])
      return
    }
    const source = { fs: host.fs, projectPath: onDesktop() ? host.projectPath : null }
    setLoading(true)
    try {
      const next = await list(source)
      if (!current()) return
      setListing(next)
      const paths = [...next.projectWorlds, ...next.minecraftWorlds].map(world => world.path)
      keepPreviews(paths)
    } catch (cause) {
      if (!current()) return
      setError(cause instanceof Error ? cause.message : String(cause))
      setListing(null)
    } finally {
      if (current()) setLoading(false)
    }
  }
  const refresh = () => owner.run(reload)

  // Minecraft can change its worlds at any time, so the list is read again whenever it shows.
  const active = createMemo(() => options.active())
  createEffect(
    () => active() && [host.fs, host.projectPath, onDesktop(), host.refreshRevision, revision()],
    shows => {
      if (!shows) return
      owner.dismiss()
      refresh()
    }
  )
  // Loading hundreds of hidden world icons would issue a separate native
  // request per folder. Request each icon when its row first becomes visible.
  const iconRequests = createMemo(() => listing() && new Set<string>())
  createEffect(
    () =>
      active() && {
        requested: iconRequests(),
        rows: rows(),
        fs: host.fs,
        projectPath: onDesktop() ? host.projectPath : null
      },
    visible => {
      if (!visible || !visible.requested) return
      const requested = visible.requested
      const admission = owner.capture()
      for (const { path } of [...visible.rows.project, ...visible.rows.minecraft]) {
        if (requested.has(path)) continue
        requested.add(path)
        void loadIcon(visible, path).then(picture => {
          if (admission.current() && requested === iconRequests()) show(path, picture)
        })
      }
    }
  )
  onCleanup(() => {
    lists.dispose()
    for (const url of Object.values(previews)) URL.revokeObjectURL(url)
  })

  /** Runs one action at a time, and lets the next project act before it is done. */
  async function exclusively(work: (current: () => boolean) => Promise<unknown>) {
    if (busy() || owner.disposed) return
    const { current } = owner.capture()
    setBusy(true)
    try {
      await work(current)
    } finally {
      if (current()) setBusy(false)
    }
  }

  function confirmPush(row: WorldRow, projectPath: string) {
    owner.confirm({
      title: `Push “${row.title}” to the server?`,
      description:
        'Copies the world to the dedicated server. A server world with the same name is replaced; a running server on that world restarts.',
      confirmLabel: 'Push',
      run: () =>
        exclusively(async current => {
          const { nativeBdsServer } = await desktop()
          if (!current()) return
          await nativeBdsServer.pushWorld(projectPath, row.path, { replace: true })
          if (current()) await reload()
        })
    })
  }
  function confirmDelete(row: WorldRow, projectPath: string | null) {
    owner.confirm({
      title: `Delete “${row.title}”?`,
      description: 'This permanently removes the world and its files.',
      confirmLabel: 'Delete',
      danger: true,
      run: () =>
        exclusively(async current => {
          const native = await desktop()
          if (!current()) return
          if (row.location === 'minecraft') await native.deleteInstalledWorld(row.path)
          else if (!projectPath) return
          else if (row.location === 'server')
            await native.nativeBdsServer.deleteWorld(projectPath, row.name)
          else await native.deleteConfiguredWorld(projectPath, row.path)
          if (current()) await reload()
        })
    })
  }
  async function planSync(
    row: WorldRow,
    projectPath: string,
    direction: WorldSyncDirection,
    current: () => boolean
  ) {
    const backup = worldSyncBackup()
    const native = await desktop()
    if (!current()) return
    const plan = await native.planNativeWorldSync(projectPath, {
      direction,
      worldName: row.name,
      installedPath: direction === 'pull' ? row.path : undefined,
      backup
    })
    if (!current()) return
    owner.confirm({
      title: `Sync “${row.title}”?`,
      description: `${plan.source} → ${plan.destination}.${plan.destinationExists ? ' The destination will be overwritten.' : ''}${backup ? ' A timestamped backup is kept.' : ''}`,
      confirmLabel: syncActionLabel(plan),
      run: () =>
        exclusively(async current => {
          // The host gets what the user saw, so it can refuse other folders.
          await native.executeNativeWorldSync(projectPath, plan)
          if (current()) await reload()
        })
    })
  }

  function act(row: WorldRow, action: WorldAction) {
    if (busy() || !listing()) return
    const { projectPath } = host
    if (action === 'delete') {
      if (onDesktop()) confirmDelete(row, projectPath)
      return
    }
    if (action === 'pushServer') {
      if (serverAvailable() && row.location !== 'server') confirmPush(row, projectPath!)
      return
    }
    owner.run(() =>
      exclusively(async current => {
        const { location, name, path } = row
        if (action === 'reveal')
          await (location === 'project'
            ? host.revealInFileManager?.(relative(path))
            : host.revealNativePath?.(path))
        else if (location === 'server') {
          if (action !== 'open' || !projectPath || row.active) return
          const { nativeBdsServer } = await desktop()
          if (!current()) return
          await nativeBdsServer.selectWorld(projectPath, name)
          if (current()) await reload()
        } else if (action === 'open') {
          if (location === 'project') host.previewWorld(path)
          else await openMinecraftWorld(name, row.edition)
        } else if (action === 'push' || action === 'pull') {
          if (serverAvailable() && (action === 'pull' || canSync()))
            await planSync(row, projectPath!, action, current)
        } else if (action === 'revealExplorer') host.revealInExplorer(relative(path))
        else if (action === 'export') await host.exportWorld({ name, path, location })
        else await host.exportWorldTemplate({ name, path, location })
      })
    )
  }

  function rowMenu(key: string | null) {
    const row = Object.values(rows())
      .flat()
      .find(row => row.key === key)
    if (!row) return owner.menu([])
    const item = (label: string, icon: string, action: WorldAction, enabled = true) => ({
      label,
      icon,
      disabled: !enabled || busy(),
      run: () => act(row, action)
    })
    const copyName = { label: 'Copy Name', icon: 'copy', run: () => writeClipboardText(row.name) }
    const remove = { ...item('Delete…', 'trash-2', 'delete', onDesktop()), danger: true }
    if (row.location === 'server')
      return owner.menu([
        [item(row.active ? 'Active' : 'Activate', 'circle-check', 'open', !row.active)],
        [
          item('Reveal in File Manager', 'folder-open', 'reveal', !!host.revealNativePath),
          copyName
        ],
        [remove]
      ])
    const own = row.location === 'project'
    return owner.menu([
      [
        item(own ? 'Open Preview' : 'Open in Minecraft', 'eye', 'open'),
        own
          ? item('Push to Minecraft…', 'upload', 'push', canSync())
          : item('Pull into Project…', 'download', 'pull', !!host.projectPath)
      ],
      [item('Push to Server…', 'server', 'pushServer', serverAvailable())],
      [
        item('Export .mcworld', 'globe', 'export'),
        item('Export .mctemplate', 'package', 'template'),
        copyName
      ],
      [
        item(
          'Reveal in File Manager',
          'folder-open',
          'reveal',
          !!(own ? host.revealInFileManager : host.revealNativePath)
        ),
        item('Reveal in Explorer', 'locate-fixed', 'revealExplorer', own),
        remove
      ]
    ])
  }

  return {
    revision,
    filter: () => draft.filter,
    setFilter: (filter: string) => update({ filter }),
    available,
    desktop: onDesktop,
    serverAvailable,
    canSync,
    canCreate: () => available() && !!host.worldRoots[0],
    projectRoot: () => host.worldRoots[0],
    /** Whether the worlds were listed. */
    listed: () => listing() !== null,
    /** Whether Minecraft's worlds folder is somewhere. */
    minecraftFound: () => !!listing()?.minecraftRoots.length,
    loading,
    error,
    busy,
    total,
    canFilter,
    showAll,
    toggleAll: () => setShowAll(previous => !previous),
    rows,
    preview: (row: WorldRow) => previews[row.path],
    refresh,
    create: () => {
      if (available() && host.worldRoots[0]) host.createWorld(host.worldRoots[0])
    },
    createServer: () => host.createServerWorld(),
    openServer: () => host.openServerPanel(),
    act,
    confirmation: owner.confirmation,
    settle: owner.settle,
    rowMenu
  }
}

export type WorldsHost = PanelProject &
  Pick<
    ExplorerHost,
    | 'projectPath'
    | 'worldRoots'
    | 'refreshRevision'
    | 'revealInFileManager'
    | 'createWorld'
    | 'revealInExplorer'
  > & {
    readonly runtimeKind: 'web' | 'tauri'
    revealNativePath: ((path: string) => Promise<void>) | null
    /** Open world creation for the dedicated server. */
    createServerWorld(): void
    openServerPanel(): void
    previewWorld(path: string): void
    exportWorldTemplate(target: TemplateExportTarget): void | Promise<void>
    exportWorld(target: TemplateExportTarget): void | Promise<void>
  }

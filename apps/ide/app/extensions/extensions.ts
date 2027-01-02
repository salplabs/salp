import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import type { ExtensionDetails, MissingExtension, RegistryExtension } from '@salplabs/protocol'
import type { InstalledExtension } from '@salplabs/ide-runtime/browser/shell'
import { writeClipboardText } from '@salplabs/ui'
import { Cell } from '~/shared/cell'
import { createPanelDraft } from '~/shell/sidebar/draft'
import { usePanelOwner, type PanelDependencies } from '~/shell/sidebar/owner'
import { extensionThemeKey } from './extensionThemes'
import type { ExtensionsHost } from './extensionsHost'
import type { Catalog } from './installedExtensions'

export type ExtensionSection = 'project' | 'global' | 'available'
/** What the button of a row does. */
export type ExtensionAction = 'add' | 'install' | 'update' | 'allow'
export type ExtensionRow = {
  key: string
  id: string
  section: ExtensionSection
  name: string
  description: string
  /** Name of an icon. The registry has an image instead. */
  icon: string
  iconUrl: string | null
  version: string
  action: ExtensionAction | null
  /** The version that `action` installs, or else the newest one that this Salp can use. */
  target: string | undefined
  /** It doesn't work: it is missing or its code isn't allowed. */
  off: boolean
  errors: readonly string[]
  installed: InstalledExtension | null
}
type DetailsState = {
  id: string
  details: ExtensionDetails | null
  error: string | null
}

export type Extensions = ReturnType<typeof createExtensions>

/** Whether registry version `a` is newer than `b`. A local copy can have any version text. */
export function isNewer(a: string, b: string) {
  const [next, now] = [a, b].map(version => version.split('.').map(Number))
  const at = next!.findIndex((part, index) => part !== now![index])
  return at >= 0 && next![at]! > now![at]!
}

/** What the Extensions view reads and does: those of project and computer, and the registry. */
export function createExtensions(
  options: PanelDependencies<ExtensionsHost> & {
    /** Why the UI of an extension doesn't run. */
    uiErrors(): Readonly<Record<string, string>>
    visible(): boolean
  }
) {
  const { host } = options
  const { installed, prompts } = host
  const owner = usePanelOwner(options)
  const revision = owner.revision
  const [draft, update] = createPanelDraft(host, 'extensions', { filter: '' })
  const catalog = new Cell<Catalog | null>(null)
  const [catalogError, setCatalogError] = createSignal<string | null>(null)
  const catalogLoading = new Cell(false)
  const busy = new Cell<string | null>(null)
  const icons = new Map<string, Cell<string | null>>()
  const shown = new Cell<DetailsState | null>(null)
  const [selectedVersion, selectVersion] = createSignal<string | null>(null)

  async function loadCatalog(refresh: boolean) {
    if (catalogLoading.now) return
    catalogLoading.set(true)
    setCatalogError(null)
    try {
      catalog.set(await installed.catalog(refresh))
    } catch (cause) {
      setCatalogError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      catalogLoading.set(false)
    }
  }
  // The list says whether the engine answers already.
  const wanted = createMemo(() => options.visible() && installed.listedProject() !== undefined)
  createEffect(wanted, visible => {
    if (visible && !catalog.now) void loadCatalog(false)
  })

  const offers = createMemo(
    () => new Map((catalog.value?.extensions ?? []).map(offer => [offer.id, offer]))
  )

  function row(
    section: ExtensionSection,
    id: string,
    parts: {
      installed?: InstalledExtension
      missing?: MissingExtension
      offer?: RegistryExtension
      version?: string
    }
  ): ExtensionRow {
    const { installed: found, missing, offer } = parts
    const version = parts.version ?? missing?.version ?? found?.version ?? offer?.version ?? ''
    const blocked = !!found?.needsTrust && found.trusted !== true
    const newer = !!offer && found?.source !== 'project' && isNewer(offer.version, version)
    const action = missing
      ? 'install'
      : section === 'available'
        ? 'add'
        : blocked
          ? 'allow'
          : newer
            ? 'update'
            : null
    return {
      key: `${section}:${id}`,
      id,
      section,
      name: found?.name ?? offer?.name ?? id,
      description:
        (missing ? 'Not installed' : (found?.description ?? offer?.description)) ||
        found?.contributes.join(', ') ||
        id,
      icon: found?.icon ?? 'puzzle',
      iconUrl: offer?.icon ?? null,
      version,
      action,
      target: missing?.version ?? (newer ? offer.version : undefined),
      off: !!missing || blocked,
      errors: found
        ? [...found.errors, ...[options.uiErrors()[id]].filter(error => error !== undefined)]
        : [],
      installed: found ?? null
    }
  }

  const rows = createMemo(() => {
    const { extensions, missing, global } = installed.list()
    const byName = (a: ExtensionRow, b: ExtensionRow) => a.name.localeCompare(b.name)
    const project = [
      ...extensions
        .filter(item => item.source !== 'global')
        .map(item => row('project', item.id, { installed: item, offer: offers().get(item.id) })),
      ...missing
        .filter(item => item.source !== 'global')
        .map(item => row('project', item.id, { missing: item, offer: offers().get(item.id) }))
    ]
    const all = Object.entries(global).map(([id, version]) =>
      row('global', id, {
        installed: extensions.find(item => item.id === id && item.source === 'global'),
        missing: missing.find(item => item.id === id && item.source === 'global'),
        offer: offers().get(id),
        version
      })
    )
    const known = new Set([...project, ...all].map(item => item.id))
    const available = [...offers().values()]
      .filter(offer => !known.has(offer.id))
      .map(offer => row('available', offer.id, { offer }))
    return {
      project: project.sort(byName),
      global: all.sort(byName),
      available: available.sort(byName)
    }
  })
  const matching = createMemo(() => {
    const words = draft.filter.toLowerCase().split(/\s+/).filter(Boolean)
    const matches = (item: ExtensionRow) => {
      const offer = offers().get(item.id)
      const text = [item.name, item.id, item.description, offer?.author, offer?.categories]
        .flat()
        .join(' ')
        .toLowerCase()
      return words.every(word => text.includes(word))
    }
    const { project, global, available } = rows()
    return {
      project: project.filter(matches),
      global: global.filter(matches),
      available: available.filter(matches)
    }
  })
  const rowByKey = createMemo(
    () =>
      new Map(
        Object.values(rows())
          .flat()
          .map(item => [item.key, item])
      )
  )
  const find = (key: string | null) => untrack(() => (key ? rowByKey().get(key) : undefined))

  /** One change at a time, with its failure as a message. */
  function change(id: string, work: () => Promise<unknown>) {
    if (busy.now) return
    busy.set(id)
    owner.run(async () => {
      try {
        await work()
      } finally {
        busy.set(null)
      }
    })
  }
  const addToProject = (id: string, version?: string) =>
    change(id, () => installed.addToProject(id, version))
  const installForAll = (id: string, version?: string) =>
    change(id, () => installed.installForAll(id, version))

  function act(item: ExtensionRow) {
    if (item.action === 'allow') prompts.ask({ extensions: [item.installed!], scripts: false })
    else if (item.section === 'global') installForAll(item.id, item.target)
    else addToProject(item.id, item.target)
  }

  /** Asks before files are deleted from the project or the computer. */
  function confirmRemoval(item: ExtensionRow) {
    const { current } = owner.capture()
    const local = item.installed?.source === 'project'
    const title = local ? 'Delete extension' : 'Uninstall extension'
    const description = local
      ? `Delete ${item.name} and its files from this project?`
      : `Uninstall ${item.name} from this computer? Projects that list it can install it again.`
    owner.confirm({
      title,
      description,
      confirmLabel: local ? 'Delete' : 'Uninstall',
      danger: true,
      run: () =>
        local
          ? host.withDirtyGuard(
              // The user can open another project while they decide.
              () => {
                if (current() && find(item.key)?.installed === item.installed)
                  change(item.id, () => installed.deleteFromProject(item.id))
              },
              title,
              description
            )
          : change(item.id, () => installed.uninstall(item.id))
    })
  }

  function rowMenu(key: string | null) {
    const item = find(key)
    if (!item) return owner.menu([])
    const { id, section } = item
    const found = item.installed
    const local = found?.source === 'project'
    const inProject = untrack(rows).project.some(other => other.id === id)
    const everywhere = untrack(rows).global.some(other => other.id === id)
    return owner.menu(
      [
        [
          ...(offers().has(id)
            ? [{ label: 'Show details', icon: 'info', run: () => showDetails(id) }]
            : []),
          ...(!inProject
            ? [
                {
                  label: 'Add to project',
                  icon: 'folder-plus',
                  run: () => addToProject(id, section === 'global' ? item.version : undefined)
                }
              ]
            : []),
          ...(!everywhere && offers().has(id)
            ? [
                {
                  label: 'Install for all projects',
                  icon: 'download',
                  run: () => installForAll(id)
                }
              ]
            : []),
          ...(found?.needsTrust && section === 'project'
            ? [
                found.trusted
                  ? {
                      label: 'Stop allowing its code',
                      icon: 'shield-off',
                      run: () => {
                        if (installed.listNow().extensions.includes(found))
                          change(id, () =>
                            installed.trust({ extensions: [found], scripts: false }, false)
                          )
                      }
                    }
                  : {
                      label: 'Allow its code…',
                      icon: 'shield-check',
                      run: () => {
                        if (installed.listNow().extensions.includes(found))
                          prompts.ask({ extensions: [found], scripts: false })
                      }
                    }
              ]
            : [])
        ],
        found?.themes.length
          ? [
              {
                label: 'Set color theme',
                icon: 'palette',
                children: [
                  found.themes.map(theme => ({
                    label: theme.label,
                    icon: theme.document.mode === 'dark' ? 'moon' : 'sun',
                    run: () =>
                      installed.setTheme(
                        found.source === 'global' ? 'global' : 'workspace',
                        theme.document.mode,
                        extensionThemeKey(id, theme.id)
                      )
                  }))
                ]
              }
            ]
          : [],
        [
          { label: 'Copy extension ID', icon: 'copy', run: () => writeClipboardText(id) },
          ...(section === 'project' && !local
            ? [
                {
                  label: 'Remove from project',
                  icon: 'folder-minus',
                  run: () => change(id, () => installed.removeFromProject(id))
                }
              ]
            : []),
          ...(local || section === 'global'
            ? [
                {
                  label: local ? 'Delete…' : 'Uninstall…',
                  icon: 'trash-2',
                  danger: true,
                  run: () => confirmRemoval(item)
                }
              ]
            : [])
        ]
      ].filter(group => group.length)
    )
  }

  /** The chosen version, or the newest one that this Salp can use. The details have to tell. */
  const shownVersion = createMemo(
    () =>
      selectedVersion() ??
      shown.value?.details?.versions.find(({ size }) => size !== null)?.version ??
      null
  )
  const has = (item: ExtensionRow) =>
    item.action !== 'install' && (shownVersion() ?? item.version) === item.version

  async function showDetails(id: string) {
    if (!untrack(offers).has(id)) return
    selectVersion(null)
    const opened: DetailsState = { id, details: null, error: null }
    shown.set(opened)
    const isCurrent = () => shown.now === opened
    try {
      const details = await installed.details(id)
      if (isCurrent()) shown.set({ id, details, error: null })
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      if (isCurrent()) shown.set({ id, details: null, error })
    }
  }

  return {
    revision,
    filter: () => draft.filter,
    setFilter: (filter: string) => update({ filter }),
    loading: () => installed.loading() || catalogLoading.value,
    error: installed.error,
    catalogError,
    /** The registry couldn't be reached, so the list may be old. */
    stale: () => catalog.value?.stale ?? false,
    busy: () => busy.value,
    rows: matching,
    refresh() {
      for (const [url, icon] of icons) if (!icon.now) icons.delete(url)
      void installed.refresh()
      void loadCatalog(true)
    },
    act,
    open: (key: string) => {
      const item = find(key)
      if (item) void showDetails(item.id)
    },
    scriptsBlocked: installed.scriptsBlocked,
    allowScripts: () => prompts.ask({ extensions: [], scripts: true }),
    /** An image, which is loaded when a row first shows it. */
    icon(url: string | null) {
      if (!url) return undefined
      let icon = icons.get(url)
      if (!icon) {
        const loading = new Cell<string | null>(null)
        icons.set(url, (icon = loading))
        // Without it, the row keeps its default icon until the user refreshes.
        installed.icon(url).then(
          image => loading.set(image),
          () => undefined
        )
      }
      return icon.value ?? undefined
    },
    details: {
      id: () => shown.value?.id ?? null,
      offer: () => (shown.value ? offers().get(shown.value.id) : undefined),
      loaded: () => shown.value?.details ?? null,
      error: () => shown.value?.error ?? null,
      /** Whether the project has the chosen version, or its own copy that replaces all versions. */
      inProject: () =>
        rows().project.some(
          item => item.id === shown.value?.id && (item.installed?.source === 'project' || has(item))
        ),
      forAllProjects: () => rows().global.some(item => item.id === shown.value?.id && has(item)),
      version: shownVersion,
      /** This Salp can't use any version. */
      unusable: () => !!shown.value?.details && !shownVersion(),
      selectVersion,
      retry: () => shown.now && void showDetails(shown.now.id),
      close: () => shown.set(null)
    },
    addToProject,
    installForAll,
    confirmation: owner.confirmation,
    settle: owner.settle,
    rowMenu
  }
}

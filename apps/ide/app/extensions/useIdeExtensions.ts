import { Cell } from '~/shared/cell'
import type { ProjectSelection } from '~/project/projectOperation'
import { setEditorLanguages } from './languages'
import { Accessor, createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'
import { applyIdeTheme, builtinTheme, mergeTheme, disposeTheme } from './theme'
import { useColorMode } from '~/settings/useColorMode'

import {
  builtinThemeKey,
  createGlobalExtensionStore,
  discoverExtensions,
  extensionThemeKey,
  mergeExtensionSnapshots,
  scopedExtensionStore,
  themeRefKey,
  type ExtensionFileStore,
  type ExtensionRecord,
  type ExtensionScope,
  type ExtensionSnapshot,
  type ExtensionTheme,
  type ThemeDocument
} from '@salplabs/ide-runtime/browser/shell'
import { browserStorage, readStored, writeStored } from '~/shared/persistentStorage'

type ThemeMode = 'light' | 'dark'
type ThemeSelections = Record<ThemeMode, string | null>

export type ExtensionHost = {
  records: Accessor<ExtensionRecord[]>
  themes: Accessor<ExtensionTheme[]>
  themeOptions: Accessor<ExtensionThemeOption[]>
  loading: Accessor<boolean>
  error: Accessor<string | null>
  resolvedTheme: Accessor<ThemeDocument>
  globalThemes: Accessor<ThemeSelections>
  workspaceThemes: Accessor<ThemeSelections>
  refresh: () => Promise<void>
  setEnabled: (record: ExtensionRecord, enabled: boolean) => Promise<void>
  deleteExtension: (record: ExtensionRecord) => Promise<void>
  setTheme: (scope: ExtensionScope, mode: ThemeMode, key: string | null) => void
  themeKey: (theme: ExtensionTheme) => string
}

type ExtensionThemeOption = {
  key: string
  label: string
  description: string
  mode: 'light' | 'dark'
  scope: ExtensionScope | 'builtin'
  theme: ExtensionTheme | null
}

function storedJson<T>(key: string, fallback: T): T {
  const raw = readStored(browserStorage(), key)
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function emptyThemeSelections(): ThemeSelections {
  return { light: null, dark: null }
}

function readThemeSelections(key: string): ThemeSelections {
  const values = storedJson<Partial<ThemeSelections> | null>(key, null)
  return {
    light: typeof values?.light === 'string' && values.light ? values.light : null,
    dark: typeof values?.dark === 'string' && values.dark ? values.dark : null
  }
}

function persistJson(key: string, value: unknown) {
  writeStored(browserStorage(), key, JSON.stringify(value))
}

function enabledKey(scope: ExtensionScope, projectId?: string) {
  return scope === 'global'
    ? 'salp-ide-extensions-enabled-global'
    : `salp-ide-extensions-enabled-workspace:${projectId ?? 'unknown'}`
}

function themeKey(scope: ExtensionScope, projectId?: string) {
  return scope === 'global'
    ? 'salp-ide-theme-global'
    : `salp-ide-theme-workspace:${projectId ?? 'unknown'}`
}

function applyEnabled(snapshot: ExtensionSnapshot, projectId?: string): ExtensionSnapshot {
  const enabledGlobal = storedJson<Record<string, boolean>>(enabledKey('global'), {})
  const enabledWorkspace = storedJson<Record<string, boolean>>(
    enabledKey('workspace', projectId),
    {}
  )
  const records = snapshot.records.map(record => ({
    ...record,
    enabled: record.manifest
      ? ((record.scope === 'global'
          ? enabledGlobal[record.manifest.id]
          : enabledWorkspace[record.manifest.id]) ?? true)
      : false
  }))
  const effectiveById = new Map<string, ExtensionRecord>()
  for (const record of records) {
    if (!record.manifest || record.errors.length > 0) continue
    const existing = effectiveById.get(record.manifest.id)
    if (!existing || (record.scope === 'workspace' && existing.scope === 'global'))
      effectiveById.set(record.manifest.id, record)
  }
  const effective = [...effectiveById.values()].sort((a, b) =>
    (a.manifest?.name ?? a.directory).localeCompare(b.manifest?.name ?? b.directory)
  )
  return {
    records,
    effective,
    themes: effective
      .flatMap(record => (record.enabled ? record.themes : []))
      .sort((a, b) => a.label.localeCompare(b.label) || a.extensionId.localeCompare(b.extensionId))
  }
}

function themeOption(theme: ExtensionTheme): ExtensionThemeOption {
  return {
    key: extensionThemeKey(theme),
    label: theme.label,
    description: `${theme.extensionName} · ${theme.scope === 'workspace' ? 'This Project' : 'Global'}`,
    mode: theme.document.mode,
    scope: theme.scope,
    theme
  }
}

export function useIdeExtensions({
  project,
  projectNow
}: Pick<ProjectSelection, 'project' | 'projectNow'>): ExtensionHost {
  const [snapshot, setSnapshot] = createSignal<ExtensionSnapshot>({
    records: [],
    effective: [],
    themes: []
  })
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  let globalStore: Promise<ExtensionFileStore> | undefined
  let refreshRevision = 0
  let disposed = false
  const globalThemes = new Cell(readThemeSelections(themeKey('global')))
  const workspaceThemes = new Cell(emptyThemeSelections())
  const colorMode = useColorMode()
  const themeDocument = typeof document === 'undefined' ? null : document

  const records = createMemo(() => snapshot().records)
  const themes = createMemo(() => snapshot().themes)
  const optionsList = createMemo<ExtensionThemeOption[]>(() => {
    return [
      {
        key: builtinThemeKey('light'),
        label: 'Salp Light',
        description: 'Built-in',
        mode: 'light' as const,
        scope: 'builtin' as const,
        theme: null
      },
      {
        key: builtinThemeKey('dark'),
        label: 'Salp Dark',
        description: 'Built-in',
        mode: 'dark' as const,
        scope: 'builtin' as const,
        theme: null
      },
      ...themes().map(themeOption)
    ].sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key))
  })

  function currentTheme(key: string | null, mode: ThemeMode): ThemeDocument | null {
    if (!key) return null
    if (key === builtinThemeKey(mode)) return builtinTheme(mode)
    return (
      themes().find(theme => extensionThemeKey(theme) === key && theme.document.mode === mode)
        ?.document ?? null
    )
  }

  const resolvedTheme = createMemo(() => {
    const mode: ThemeMode = colorMode.value === 'dark' ? 'dark' : 'light'
    const selected =
      currentTheme(workspaceThemes.value[mode], mode) ??
      currentTheme(globalThemes.value[mode], mode)
    return selected ? mergeTheme(builtinTheme(mode), selected) : builtinTheme(mode)
  })
  function ensureGlobalStore() {
    return (globalStore ??= createGlobalExtensionStore().catch(cause => {
      globalStore = undefined
      throw cause
    }))
  }

  let cachedGlobalSnapshot: ExtensionSnapshot | null = null

  async function refresh(options?: { reuseGlobal?: boolean }) {
    if (disposed) return
    const revision = ++refreshRevision
    const current = projectNow()
    const isCurrent = () => !disposed && revision === refreshRevision && current === projectNow()
    setLoading(() => true)
    setError(() => null)
    try {
      let globalDiscovered = options?.reuseGlobal ? cachedGlobalSnapshot : null
      let workspaceDiscovered: ExtensionSnapshot | null = null
      if (globalDiscovered) {
        if (current) {
          workspaceDiscovered = await discoverExtensions([
            { scope: 'workspace' as const, store: scopedExtensionStore(current.fs) }
          ])
        }
      } else {
        const global = await ensureGlobalStore()
        if (!isCurrent()) return
        const [nextGlobal, nextWorkspace] = await Promise.all([
          discoverExtensions([{ scope: 'global', store: global }]),
          current
            ? discoverExtensions([
                { scope: 'workspace' as const, store: scopedExtensionStore(current.fs) }
              ])
            : Promise.resolve(null)
        ])
        if (!isCurrent()) return
        globalDiscovered = nextGlobal
        if (!import.meta.env?.DEV || nextGlobal.records.length > 0) {
          cachedGlobalSnapshot = nextGlobal
        }
        workspaceDiscovered = nextWorkspace
      }
      if (isCurrent()) {
        const discovered = mergeExtensionSnapshots(globalDiscovered, workspaceDiscovered)
        setSnapshot(() => applyEnabled(discovered, current?.id))
      }
    } catch (cause) {
      if (isCurrent()) {
        setError(() => (cause instanceof Error ? cause.message : String(cause)))
        setSnapshot(() => ({ records: [], effective: [], themes: [] }))
      }
    } finally {
      if (isCurrent()) setLoading(() => false)
    }
  }

  async function setEnabled(record: ExtensionRecord, enabled: boolean) {
    if (!record.manifest) return
    const key = enabledKey(record.scope, projectNow()?.id)
    const values = storedJson<Record<string, boolean>>(key, {})
    values[record.manifest.id] = enabled
    persistJson(key, values)
    await refresh()
  }

  async function deleteExtension(record: ExtensionRecord) {
    if (record.scope === 'global') {
      await (await globalStore)?.remove(record.directory)
    } else if (projectNow()) {
      await scopedExtensionStore(projectNow()!.fs).remove(record.directory)
    }
    await refresh()
  }

  function setTheme(scope: ExtensionScope, mode: ThemeMode, key: string | null) {
    const selection = scope === 'global' ? globalThemes : workspaceThemes
    selection.set({ ...selection.now, [mode]: key })
    const id = projectNow()?.id
    if (scope === 'global' || id !== undefined) persistJson(themeKey(scope, id), selection.now)
  }

  const host = {
    records,
    themes,
    themeOptions: optionsList,
    loading,
    error,
    resolvedTheme,
    globalThemes: () => globalThemes.value,
    workspaceThemes: () => workspaceThemes.value,
    refresh,
    setEnabled,
    deleteExtension,
    setTheme,
    themeKey: (theme: ExtensionTheme) =>
      themeRefKey({ scope: theme.scope, extensionId: theme.extensionId, themeId: theme.id })
  }
  onCleanup(() => {
    setEditorLanguages([])
    disposed = true
    if (themeDocument) disposeTheme(themeDocument)
  })
  createEffect(snapshot, value => {
    setEditorLanguages(
      value.effective.flatMap(record =>
        record.enabled
          ? (record.manifest?.contributes?.languages ?? []).filter(language => language.lexer)
          : []
      )
    )
  })
  createEffect(project, current => {
    setEditorLanguages([])
    workspaceThemes.set(
      current ? readThemeSelections(themeKey('workspace', current.id)) : emptyThemeSelections()
    )
    void refresh({ reuseGlobal: cachedGlobalSnapshot !== null })
  })
  createEffect(resolvedTheme, applyIdeTheme)
  return host
}

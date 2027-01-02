import { Cell } from '~/shared/cell'
import type { ProjectSelection } from '~/project/projectOperation'
import { setEditorLanguages } from './languages'
import { Accessor, createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'
import { applyTheme, builtinTheme, mergeTheme, disposeTheme } from './theme'
import { useColorMode } from '~/settings/useColorMode'

import {
  builtinThemeKey,
  createGlobalExtensionStore,
  scanExtensions,
  extensionThemeKey,
  buildExtensionSnapshot,
  scopedExtensionStore,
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

function enabledRecords(records: ExtensionRecord[], scope: ExtensionScope, projectId?: string) {
  const enabled = storedJson<Record<string, boolean>>(enabledKey(scope, projectId), {})
  return records.map(record => ({
    ...record,
    enabled: record.manifest ? (enabled[record.manifest.id] ?? true) : false
  }))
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

export function useExtensions({
  project,
  projectNow
}: Pick<ProjectSelection, 'project' | 'projectNow'>): ExtensionHost {
  const empty: ExtensionSnapshot = { records: [], effective: [], themes: [] }
  const snapshot = new Cell<ExtensionSnapshot & { owner: ReturnType<typeof project> }>({
    owner: null,
    ...empty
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

  const records = createMemo(() => snapshot.value.records)
  const themes = createMemo(() => snapshot.value.themes)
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

  let cachedGlobal: ExtensionRecord[] | null = null

  async function refresh(options?: { reuseGlobal?: boolean }) {
    if (disposed) return
    const revision = ++refreshRevision
    const current = projectNow()
    const isCurrent = () => !disposed && revision === refreshRevision && current === projectNow()
    setLoading(() => true)
    setError(() => null)
    try {
      const cached = options?.reuseGlobal && cachedGlobal
      const store = cached ? null : await ensureGlobalStore()
      if (!isCurrent()) return
      const [global, workspace] = await Promise.all([
        store ? scanExtensions({ scope: 'global', store }) : cached || [],
        current
          ? scanExtensions({ scope: 'workspace', store: scopedExtensionStore(current.fs) })
          : []
      ])
      if (!isCurrent()) return
      cachedGlobal = import.meta.env?.DEV && !global.length ? null : global
      snapshot.set({
        owner: current,
        ...buildExtensionSnapshot([
          ...enabledRecords(global, 'global'),
          ...enabledRecords(workspace, 'workspace', current?.id)
        ])
      })
    } catch (cause) {
      if (isCurrent()) {
        setError(() => (cause instanceof Error ? cause.message : String(cause)))
        snapshot.set({ ...empty, owner: current })
      }
    } finally {
      if (isCurrent()) setLoading(() => false)
    }
  }

  function accepts(record: ExtensionRecord) {
    const { owner, records } = snapshot.now
    return (
      !disposed &&
      (record.scope === 'global' || (owner && owner === projectNow() && records.includes(record)))
    )
  }

  async function setEnabled(record: ExtensionRecord, enabled: boolean) {
    if (!record.manifest || !accepts(record)) return
    const key = enabledKey(record.scope, snapshot.now.owner?.id)
    const values = storedJson<Record<string, boolean>>(key, {})
    values[record.manifest.id] = enabled
    persistJson(key, values)
    await refresh()
  }

  async function deleteExtension(record: ExtensionRecord) {
    if (!accepts(record)) return
    if (record.scope === 'global') {
      await (await globalStore)?.remove(record.directory)
    } else if (snapshot.now.owner) {
      await scopedExtensionStore(snapshot.now.owner.fs).remove(record.directory)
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
    themeKey: extensionThemeKey
  }
  onCleanup(() => {
    setEditorLanguages([])
    disposed = true
    if (themeDocument) disposeTheme(themeDocument)
  })
  createEffect(
    () => snapshot.value,
    value => {
      setEditorLanguages(
        value.effective.flatMap(record =>
          record.enabled
            ? (record.manifest?.contributes?.languages ?? []).filter(language => language.lexer)
            : []
        )
      )
    }
  )
  createEffect(project, current => {
    if (snapshot.now.owner !== current) snapshot.set({ ...empty, owner: current })
    workspaceThemes.set(
      current ? readThemeSelections(themeKey('workspace', current.id)) : emptyThemeSelections()
    )
    void refresh({ reuseGlobal: true })
  })
  createEffect(resolvedTheme, applyTheme)
  return host
}

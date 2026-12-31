import { setEditorLanguages } from '../extensions/languages'
import {
  Accessor,
  Signal,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack
} from '@solidjs/signals'
import { createThemeScope, nativeThemeValue, themeRoleReferences } from '@salplabs/ui/theme'
import { useColorMode } from '~/composables/useColorMode'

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
  type OpenedProject,
  type ThemeDocument
} from '@salplabs/ide-runtime/browser/shell'
import { browserStorage, readStored, writeStored } from '~/utils/persistentStorage'

type ThemeMode = 'light' | 'dark'
type ThemeSelections = Record<ThemeMode, string | null>

export type ExtensionHost = {
  records: Accessor<ExtensionRecord[]>
  themes: Accessor<ExtensionTheme[]>
  themeOptions: Accessor<ExtensionThemeOption[]>
  loading: Signal<boolean>
  error: Signal<string | null>
  resolvedTheme: Accessor<ThemeDocument>
  globalThemes: Signal<ThemeSelections>
  workspaceThemes: Signal<ThemeSelections>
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

const UI_NEUTRAL = {
  50: 'var(--salp-color-neutral-50)',
  100: 'var(--salp-color-neutral-100)',
  200: 'var(--salp-color-neutral-200)',
  300: 'var(--salp-color-neutral-300)',
  400: 'var(--salp-color-neutral-400)',
  500: 'var(--salp-color-neutral-500)',
  600: 'var(--salp-color-neutral-600)',
  700: 'var(--salp-color-neutral-700)',
  800: 'var(--salp-color-neutral-800)',
  900: 'var(--salp-color-neutral-900)'
} as const

// Built-in appearance references the CSS defaults, so each mode keeps its own
// accent step and semantic colors instead of one palette pinned for both.
const DEFAULT_UI: Record<string, string | Record<string, string>> = themeRoleReferences()

// Editor chrome follows the shell surfaces so the code area reads as part of
// the workbench. Selection stays a literal color because canvas consumers read
// `--salp-editor-selection` unresolved via getComputedStyle.
const DEFAULT_EDITOR = {
  background: 'var(--salp-surface)',
  foreground: UI_NEUTRAL[800],
  selection: 'rgb(249 115 22 / 0.2)',
  activeLine: 'color-mix(in oklab, var(--salp-text-highlighted) 3.5%, var(--salp-surface))',
  cursor: '#ea580c',
  gutter: UI_NEUTRAL[400],
  syntax: {
    comment: UI_NEUTRAL[500],
    name: UI_NEUTRAL[800],
    type: '#a16207',
    property: '#c2410c',
    function: '#7c3aed',
    string: '#007f45',
    number: '#0e7490',
    keyword: '#be123c',
    operator: UI_NEUTRAL[600],
    punctuation: UI_NEUTRAL[500],
    meta: '#7c3aed',
    invalid: '#b91c1c'
  }
}

const DARK_EDITOR = {
  background: 'var(--salp-surface)',
  foreground: UI_NEUTRAL[200],
  selection: 'rgb(251 146 60 / 0.24)',
  activeLine: 'color-mix(in oklab, var(--salp-text-highlighted) 4%, var(--salp-surface))',
  cursor: '#fb923c',
  gutter: UI_NEUTRAL[600],
  // Warm keys and values against cool calls and numbers, so structure reads at a glance on graphite.
  syntax: {
    comment: UI_NEUTRAL[500],
    name: UI_NEUTRAL[200],
    type: '#f5d47a',
    property: '#fdba74',
    function: '#a5b4fc',
    string: '#75edae',
    number: '#7dd3fc',
    keyword: '#ff9580',
    operator: UI_NEUTRAL[400],
    punctuation: UI_NEUTRAL[500],
    meta: '#c4b5fd',
    invalid: '#f87171'
  }
}

/** Salp's ember glow; the first-paint backdrop (public/salp-startup.css) uses the same hues. */
const BUILTIN_CHROME = {
  light: {
    glow: 'color-mix(in oklab, #efaa22 26%, transparent)',
    glowFar: 'color-mix(in oklab, #db3828 12%, transparent)'
  },
  dark: {
    glow: 'color-mix(in oklab, #efaa22 13%, transparent)',
    glowFar: 'color-mix(in oklab, #db3828 11%, transparent)'
  }
} as const

export function builtinTheme(mode: 'light' | 'dark'): ThemeDocument {
  return {
    schemaVersion: 1,
    mode,
    ui: DEFAULT_UI,
    editor: mode === 'dark' ? DARK_EDITOR : DEFAULT_EDITOR,
    chrome: BUILTIN_CHROME[mode]
  }
}

const themeScopes = new WeakMap<Document, ReturnType<typeof createThemeScope>>()
const appliedThemes = new WeakMap<Document, string>()

export function applyIdeTheme(theme: ThemeDocument): void {
  if (typeof document === 'undefined') return
  let scope = themeScopes.get(document)
  if (!scope) {
    scope = createThemeScope(document)
    themeScopes.set(document, scope)
  }
  const signature = JSON.stringify(theme)
  const previous = appliedThemes.get(document)
  appliedThemes.set(document, signature)
  const apply = () => applyThemeScope(scope, theme)
  // Cross-fade real switches. While the initial workspace restores, the saved theme
  // settling in applies directly so startup never animates (see ShellLayout).
  const reduced =
    typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  if (
    previous &&
    previous !== signature &&
    !reduced &&
    !('salpRestoring' in document.documentElement.dataset) &&
    typeof document.startViewTransition === 'function'
  )
    crossFade(apply)
  else apply()
}

/**
 * The fade shows a still picture of the old workbench over the live one. Once something scrolls,
 * for example with momentum left from before, the two no longer match, so the fade ends there.
 */
function crossFade(apply: () => void): void {
  const transition = document.startViewTransition(apply)
  const stop = () => transition.skipTransition()
  document.addEventListener('scroll', stop, { capture: true, once: true, passive: true })
  const finish = () => document.removeEventListener('scroll', stop, true)
  // Both promises fail when the fade is skipped, also by the browser, for example in a hidden window.
  transition.ready.catch(() => {})
  transition.finished.then(finish, finish)
}

function applyThemeScope(scope: ReturnType<typeof createThemeScope>, theme: ThemeDocument) {
  const editor = theme.editor
  scope.apply({
    mode: theme.mode,
    colors: theme.ui,
    variables: {
      '--salp-editor-background': editor.background,
      '--salp-editor-foreground': editor.foreground,
      '--salp-editor-selection': editor.selection,
      '--salp-editor-active-line': editor.activeLine,
      '--salp-editor-cursor': editor.cursor,
      '--salp-editor-gutter': editor.gutter,
      ...(editor.link ? { '--salp-editor-link': editor.link } : {}),
      ...Object.fromEntries(
        Object.entries(editor.syntax).map(([role, color]) => [`--salp-editor-${role}`, color])
      ),
      ...Object.fromEntries(
        (editor.brackets ?? []).map((color, depth) => [`--salp-editor-bracket-${depth + 1}`, color])
      ),
      ...(theme.chrome?.glow ? { '--salp-shell-glow': theme.chrome.glow } : {}),
      ...(theme.chrome?.glowFar ? { '--salp-shell-glow-far': theme.chrome.glowFar } : {})
    }
  })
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
  const raw = readStored(browserStorage(), key)
  if (!raw) return emptyThemeSelections()
  try {
    const parsed: unknown = JSON.parse(raw)
    // Migrate the original single-selection format. Assigning the old value to
    // both slots preserves built-in selections without metadata; an extension
    // theme is only accepted when its declared mode matches the active slot.
    if (typeof parsed === 'string') {
      return { light: parsed || null, dark: parsed || null }
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const values = parsed as Record<string, unknown>
      return {
        light: typeof values.light === 'string' && values.light ? values.light : null,
        dark: typeof values.dark === 'string' && values.dark ? values.dark : null
      }
    }
  } catch {
    // Invalid preferences are treated as cleared preferences.
  }
  return emptyThemeSelections()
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

function mergeTheme(base: ThemeDocument, selected: ThemeDocument): ThemeDocument {
  const ui = { ...base.ui }
  for (const [role, value] of Object.entries(selected.ui)) {
    const inherited = ui[role]
    ui[role] =
      value && typeof value === 'object' && inherited && typeof inherited === 'object'
        ? { ...inherited, ...value }
        : value
  }
  const editor = { ...base.editor, ...selected.editor }
  const chrome = { ...base.chrome, ...selected.chrome }
  return {
    ...selected,
    ui,
    chrome: Object.fromEntries(
      Object.entries(chrome).map(([key, value]) => [key, nativeThemeValue(value)])
    ),
    editor: {
      ...(Object.fromEntries(
        Object.entries(editor)
          .filter(([key]) => key !== 'syntax' && key !== 'brackets')
          .map(([key, value]) => [key, nativeThemeValue(value as string)])
      ) as Omit<ThemeDocument['editor'], 'syntax' | 'brackets'>),
      // Without `brackets` the editor's per-mode defaults (editorTheme.ts) apply.
      brackets: editor.brackets?.map(color => nativeThemeValue(color)),
      syntax: Object.fromEntries(
        Object.entries({ ...base.editor.syntax, ...selected.editor.syntax }).map(
          ([role, value]) => [role, nativeThemeValue(value)]
        )
      )
    }
  }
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

let singleton: ExtensionHost | null = null

export function useIdeExtensions(options?: {
  project?: Accessor<OpenedProject | null>
  currentProject?: () => OpenedProject | null
}): ExtensionHost {
  if (singleton) return singleton
  const project = options?.project ?? (() => null)
  const currentProject = options?.currentProject ?? (() => untrack(project))
  const snapshot = createSignal<ExtensionSnapshot>({ records: [], effective: [], themes: [] })
  const loading = createSignal(false)
  const error = createSignal<string | null>(null)
  let globalStore: ExtensionFileStore | null = null
  let globalStorePending: Promise<ExtensionFileStore> | undefined
  let refreshRevision = 0
  let disposed = false
  let acceptedGlobalThemes = readThemeSelections(themeKey('global'))
  let acceptedWorkspaceThemes = emptyThemeSelections()
  const globalThemes = createSignal<ThemeSelections>(acceptedGlobalThemes)
  const workspaceThemes = createSignal<ThemeSelections>(acceptedWorkspaceThemes)
  const colorMode = useColorMode()
  const themeDocument = typeof document === 'undefined' ? null : document

  const records = createMemo(() => snapshot[0]().records)
  const themes = createMemo(() => snapshot[0]().themes)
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
      currentTheme(workspaceThemes[0]()[mode], mode) ?? currentTheme(globalThemes[0]()[mode], mode)
    return selected ? mergeTheme(builtinTheme(mode), selected) : builtinTheme(mode)
  })
  function ensureGlobalStore(): Promise<ExtensionFileStore> {
    const store = globalStore
    if (store) return Promise.resolve(store)
    if (globalStorePending) return globalStorePending
    const pending = createGlobalExtensionStore()
      .then(store => {
        globalStore = store
        return store
      })
      .finally(() => {
        if (globalStorePending === pending) globalStorePending = undefined
      })
    globalStorePending = pending
    return pending
  }

  let cachedGlobalSnapshot: ExtensionSnapshot | null = null

  async function refresh(options?: { reuseGlobal?: boolean }) {
    if (disposed) return
    const revision = ++refreshRevision
    const current = currentProject()
    const isCurrent = () =>
      !disposed && revision === refreshRevision && current === currentProject()
    loading[1](() => true)
    error[1](() => null)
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
        globalDiscovered = nextGlobal
        if (!import.meta.env?.DEV || nextGlobal.records.length > 0) {
          cachedGlobalSnapshot = nextGlobal
        }
        workspaceDiscovered = nextWorkspace
      }
      if (isCurrent()) {
        const discovered = mergeExtensionSnapshots(globalDiscovered, workspaceDiscovered)
        snapshot[1](() => applyEnabled(discovered, current?.id))
      }
    } catch (cause) {
      if (isCurrent()) {
        error[1](() => (cause instanceof Error ? cause.message : String(cause)))
        snapshot[1](() => ({ records: [], effective: [], themes: [] }))
      }
    } finally {
      if (isCurrent()) loading[1](() => false)
    }
  }

  async function setEnabled(record: ExtensionRecord, enabled: boolean) {
    if (!record.manifest) return
    const key = enabledKey(record.scope, currentProject()?.id)
    const values = storedJson<Record<string, boolean>>(key, {})
    values[record.manifest.id] = enabled
    persistJson(key, values)
    await refresh()
  }

  async function deleteExtension(record: ExtensionRecord) {
    if (record.scope === 'global') {
      await globalStore?.remove(record.directory)
    } else if (currentProject()) {
      await scopedExtensionStore(currentProject()!.fs).remove(record.directory)
    }
    await refresh()
  }

  function setTheme(scope: ExtensionScope, mode: ThemeMode, key: string | null) {
    if (scope === 'global') {
      acceptedGlobalThemes = { ...acceptedGlobalThemes, [mode]: key }
      globalThemes[1](acceptedGlobalThemes)
      persistJson(themeKey('global'), acceptedGlobalThemes)
    } else {
      acceptedWorkspaceThemes = { ...acceptedWorkspaceThemes, [mode]: key }
      workspaceThemes[1](acceptedWorkspaceThemes)
      if (currentProject()) {
        persistJson(themeKey('workspace', currentProject()!.id), acceptedWorkspaceThemes)
      }
    }
  }

  const host = {
    records,
    themes,
    themeOptions: optionsList,
    loading,
    error,
    resolvedTheme,
    globalThemes,
    workspaceThemes,
    refresh,
    setEnabled,
    deleteExtension,
    setTheme,
    themeKey: (theme: ExtensionTheme) =>
      themeRefKey({ scope: theme.scope, extensionId: theme.extensionId, themeId: theme.id })
  }
  singleton = host
  onCleanup(() => {
    setEditorLanguages([])
    disposed = true
    if (singleton === host) singleton = null
    if (themeDocument) {
      themeScopes.get(themeDocument)?.dispose()
      themeScopes.delete(themeDocument)
    }
  })
  // Initial discovery scans global extensions; subsequent project transitions reuse cached global records.
  createEffect(snapshot[0], value => {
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
    acceptedWorkspaceThemes = current
      ? readThemeSelections(themeKey('workspace', current.id))
      : emptyThemeSelections()
    workspaceThemes[1](acceptedWorkspaceThemes)
    void refresh({ reuseGlobal: cachedGlobalSnapshot !== null })
  })
  createEffect(resolvedTheme, applyIdeTheme)
  return host
}

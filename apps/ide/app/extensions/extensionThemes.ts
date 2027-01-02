import { createEffect, createMemo, onCleanup, type Accessor } from '@solidjs/signals'
import type { InstalledExtension, ThemeDocument } from '@salplabs/ide-runtime/browser/shell'
import { useColorMode } from '~/settings/useColorMode'
import { Cell } from '~/shared/cell'
import { browserStorage, readStored, writeStored } from '~/shared/persistentStorage'
import type { ProjectSelection } from '~/project/projectOperation'
import { applyIdeTheme, builtinTheme, disposeTheme, mergeTheme } from './theme'

export type ThemeMode = 'light' | 'dark'
/** Whether a theme applies to all projects or only to the open one. */
export type ThemeScope = 'global' | 'workspace'
type ThemeSelections = Record<ThemeMode, string | null>
type ThemeOption = {
  key: string
  label: string
  description: string
  mode: ThemeMode
  document: ThemeDocument | null
}

const LAST_THEME = 'salp-ide-theme-last'
const builtinKey = (mode: ThemeMode) => `builtin:${mode}`
export const extensionThemeKey = (extensionId: string, themeId: string) =>
  `${extensionId}:${themeId}`

function storageKey(projectId: string | null) {
  return projectId === null ? 'salp-ide-theme-global' : `salp-ide-theme-workspace:${projectId}`
}

function readJson<T>(key: string): Partial<T> | null {
  try {
    return JSON.parse(readStored(browserStorage(), key) ?? 'null') as Partial<T> | null
  } catch {
    return null
  }
}

function readSelections(projectId: string | null): ThemeSelections {
  const values = readJson<ThemeSelections>(storageKey(projectId))
  const key = (value: unknown) => (typeof value === 'string' && value ? value : null)
  return { light: key(values?.light), dark: key(values?.dark) }
}

/** The color theme: what the user can choose, what they chose, and its colors. */
export function createExtensionThemes(options: {
  workspace: Pick<ProjectSelection, 'project' | 'projectNow'>
  extensions: Accessor<readonly InstalledExtension[]>
  /** Whether `extensions` has those of the open project. */
  loaded: Accessor<boolean>
}) {
  const { workspace } = options
  const colorMode = useColorMode()
  const globalThemes = new Cell(readSelections(null))
  const workspaceThemes = new Cell<ThemeSelections>({ light: null, dark: null })
  const page = typeof document === 'undefined' ? null : document
  /** The theme shown last, so that the next start has its colors before the extensions load. */
  const last = readJson<{ key: string; document: ThemeDocument }>(LAST_THEME)

  const themeOptions = createMemo<ThemeOption[]>(() =>
    [
      ...(['light', 'dark'] as const).map(mode => ({
        key: builtinKey(mode),
        label: mode === 'light' ? 'Salp Light' : 'Salp Dark',
        description: 'Built-in',
        mode,
        document: null
      })),
      ...options.extensions().flatMap(extension =>
        extension.themes.map(theme => ({
          key: extensionThemeKey(extension.id, theme.id),
          label: theme.label,
          description: extension.name,
          mode: theme.document.mode,
          document: theme.document
        }))
      )
    ].sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key))
  )

  function find(key: string | null, mode: ThemeMode) {
    if (!key) return null
    const option = themeOptions().find(option => option.key === key && option.mode === mode)
    if (option) return { key, document: option.document ?? builtinTheme(mode) }
    const remembered = !options.loaded() && last?.key === key && last.document?.mode === mode
    return remembered ? { key, document: last.document! } : null
  }
  const selected = createMemo(() => {
    const mode: ThemeMode = colorMode.value === 'dark' ? 'dark' : 'light'
    return (
      find(workspaceThemes.value[mode], mode) ??
      find(globalThemes.value[mode], mode) ?? { key: null, document: builtinTheme(mode) }
    )
  })
  const resolvedTheme = createMemo(() => {
    const { document } = selected()
    return mergeTheme(builtinTheme(document.mode), document)
  })

  createEffect(workspace.project, project => {
    workspaceThemes.set(project ? readSelections(project.id) : { light: null, dark: null })
  })
  createEffect(resolvedTheme, applyIdeTheme)
  createEffect(selected, theme => {
    writeStored(browserStorage(), LAST_THEME, JSON.stringify(theme))
  })
  onCleanup(() => {
    if (page) disposeTheme(page)
  })

  return {
    themeOptions,
    resolvedTheme,
    globalThemes: () => globalThemes.value,
    workspaceThemes: () => workspaceThemes.value,
    setTheme(scope: ThemeScope, mode: ThemeMode, key: string | null) {
      const selections = scope === 'global' ? globalThemes : workspaceThemes
      const projectId = scope === 'global' ? null : workspace.projectNow()?.id
      selections.set({ ...selections.now, [mode]: key })
      if (projectId !== undefined)
        writeStored(browserStorage(), storageKey(projectId), JSON.stringify(selections.now))
    }
  }
}

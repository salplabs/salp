import { createThemeScope, themeRoleReferences } from '@salplabs/ui/theme'
import type { ThemeDocument } from '@salplabs/ide-runtime/browser/shell'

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

/** The colors of the logo. */
const LOGO = { salp: '#f79a35', salpFar: '#b32a4d' }
/** Salp's ember glow; the first-paint backdrop (public/salp-startup.css) uses the same hues. */
const BUILTIN_CHROME = {
  light: {
    ...LOGO,
    glow: 'color-mix(in oklab, #efaa22 26%, transparent)',
    glowFar: 'color-mix(in oklab, #db3828 12%, transparent)'
  },
  dark: {
    ...LOGO,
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

const themeScopes = new WeakMap<
  Document,
  { scope: ReturnType<typeof createThemeScope>; signature: string }
>()

export function applyTheme(theme: ThemeDocument): void {
  if (typeof document === 'undefined') return
  const previous = themeScopes.get(document)
  const scope = previous?.scope ?? createThemeScope(document)
  const signature = JSON.stringify(theme)
  themeScopes.set(document, { scope, signature })
  const apply = () => applyThemeScope(scope, theme)
  // Cross-fade real switches. While the initial workspace restores, the saved theme
  // settling in applies directly so startup never animates (see ShellLayout).
  const reduced =
    typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  if (
    previous &&
    previous.signature !== signature &&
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
      ...(theme.chrome?.glowFar ? { '--salp-shell-glow-far': theme.chrome.glowFar } : {}),
      ...(theme.chrome?.salp ? { '--salp-chain': theme.chrome.salp } : {}),
      ...(theme.chrome?.salpFar ? { '--salp-chain-far': theme.chrome.salpFar } : {})
    }
  })
}

export function mergeTheme(base: ThemeDocument, selected: ThemeDocument): ThemeDocument {
  const ui = { ...base.ui }
  for (const [role, value] of Object.entries(selected.ui)) {
    const inherited = ui[role]
    ui[role] =
      value && typeof value === 'object' && inherited && typeof inherited === 'object'
        ? { ...inherited, ...value }
        : value
  }
  return {
    ...selected,
    ui,
    // The salp chain follows the glows of the selected theme instead of the logo.
    chrome: { ...base.chrome, salp: undefined, salpFar: undefined, ...selected.chrome },
    editor: {
      ...base.editor,
      ...selected.editor,
      syntax: { ...base.editor.syntax, ...selected.editor.syntax }
    }
  }
}

export function disposeTheme(themeDocument: Document) {
  themeScopes.get(themeDocument)?.scope.dispose()
  themeScopes.delete(themeDocument)
}

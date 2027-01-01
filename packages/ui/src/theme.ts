/** The shades of a palette. */
export const THEME_SHADES = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950] as const
export type ThemeMode = 'light' | 'dark'
export type ThemePalette = Record<string, string>
export type ThemeColor = string | ThemePalette

const colorRoles = {
  background: '--salp-surface',
  backgroundMuted: '--salp-surface-muted',
  backgroundElevated: '--salp-surface-elevated',
  backgroundAccented: '--salp-surface-accented',
  backgroundInverted: '--salp-surface-inverted',
  border: '--salp-border',
  borderMuted: '--salp-border-muted',
  borderAccented: '--salp-border-accented',
  borderInverted: '--salp-border-inverted',
  text: '--salp-text',
  textMuted: '--salp-text-muted',
  textToned: '--salp-text-toned',
  textHighlighted: '--salp-text-highlighted',
  textInverted: '--salp-text-inverted',
  primary: '--salp-accent',
  secondary: '--salp-secondary',
  success: '--salp-success',
  info: '--salp-info',
  warning: '--salp-warning',
  error: '--salp-danger'
} as const
const paletteRoles = [
  'primary',
  'secondary',
  'neutral',
  'success',
  'info',
  'warning',
  'error'
] as const
const managedColors = [
  ...Object.values(colorRoles),
  '--salp-text-dimmed',
  ...paletteRoles.flatMap(role => THEME_SHADES.map(shade => `--salp-color-${role}-${shade}`))
]

/** Built-in appearance inherits CSS defaults instead of copying the semantic map. */
export function themeRoleReferences(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(colorRoles).map(([role, property]) => [role, `var(${property})`])
  )
}

export type ThemeAppearance = {
  mode: ThemeMode
  colors?: Record<string, ThemeColor>
  palettes?: Record<string, ThemePalette>
  /** Host-specific tokens, such as editor syntax colors, share the same lifetime. */
  variables?: Record<string, string>
}

export function themeVariables(appearance: ThemeAppearance): Record<string, string> {
  const variables: Record<string, string> = {}
  const palette = (role: string, values: ThemePalette) => {
    for (const shade of THEME_SHADES) {
      const value = values[shade]
      if (value) variables[`--salp-color-${role}-${shade}`] = value
    }
  }
  for (const [role, values] of Object.entries(appearance.palettes ?? {})) palette(role, values)
  for (const [role, value] of Object.entries(appearance.colors ?? {})) {
    const property = colorRoles[role as keyof typeof colorRoles]
    if (!property) continue
    if (typeof value === 'string') {
      // Themes have one role for muted and dimmed text.
      if (role === 'textMuted') variables['--salp-text-dimmed'] = value
      // Built-in themes refer to the CSS default. Setting a variable to itself would hide it.
      if (value === `var(${property})`) continue
      variables[property] = value
      if ((paletteRoles as readonly string[]).includes(role)) {
        const shade = `--salp-color-${role}-500`
        // A mix based on this shade must keep the original palette value.
        if (!new RegExp(`var\\(\\s*${shade}\\s*[,)]`, 'i').test(value)) variables[shade] = value
      }
    } else {
      palette(role, value)
      if (value[500]) variables[property] = value[500]
    }
  }
  return Object.assign(variables, appearance.variables)
}

type ThemeOwner = { appearance?: ThemeAppearance }
type ThemeRoot = {
  owners: ThemeOwner[]
  originals: Map<string, { value: string; priority: string }>
  dark: boolean
  light: boolean
}
const themeRoots = new WeakMap<Document, ThemeRoot>()

/** One document writer; temporary previews cover the application without
 * clobbering newer application values or restoring an already disposed owner. */
export function createThemeScope(document: Document) {
  const element = document.documentElement
  let root = themeRoots.get(document)
  if (!root) {
    root = {
      owners: [],
      originals: new Map(),
      dark: element.classList.contains('dark'),
      light: element.classList.contains('light')
    }
    themeRoots.set(document, root)
  }
  const state = root
  const remember = (name: string) => {
    if (!state.originals.has(name))
      state.originals.set(name, {
        value: element.style.getPropertyValue(name),
        priority: element.style.getPropertyPriority(name)
      })
  }
  for (const name of [...managedColors, 'color-scheme']) remember(name)
  const owner: ThemeOwner = {}
  state.owners.push(owner)
  const render = () => {
    const appearances = state.owners.flatMap(entry => (entry.appearance ? [entry.appearance] : []))
    const active = appearances.at(-1)
    if (!active) {
      for (const [name, original] of state.originals) {
        if (original.value) element.style.setProperty(name, original.value, original.priority)
        else element.style.removeProperty(name)
      }
      element.classList.toggle('dark', state.dark)
      element.classList.toggle('light', state.light)
      return
    }
    // Editor/host tokens inherit while a preview replaces only UI colors.
    const variables: Record<string, string> = Object.assign(
      {},
      ...appearances.map(appearance => appearance.variables),
      themeVariables(active)
    )
    for (const name of Object.keys(variables)) remember(name)
    for (const name of state.originals.keys()) {
      const value = variables[name]
      if (value !== undefined) element.style.setProperty(name, value)
      else element.style.removeProperty(name)
    }
    element.classList.toggle('dark', active.mode === 'dark')
    element.classList.toggle('light', active.mode === 'light')
    element.style.setProperty('color-scheme', active.mode)
  }
  let disposed = false
  return {
    apply(appearance: ThemeAppearance) {
      if (disposed) return
      owner.appearance = appearance
      render()
    },
    dispose() {
      if (disposed) return
      disposed = true
      state.owners.splice(state.owners.indexOf(owner), 1)
      render()
      if (!state.owners.length) themeRoots.delete(document)
    }
  }
}

import { createEffect, createSignal, onSettled } from 'solid-js'
import { createThemeScope } from '@salplabs/ui/theme'
import colors from 'tailwindcss/colors'

export const ACCENT_PALETTES = [
  'orange',
  'red',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose'
] as const
/** `salp` keeps the stylesheet's own neutrals: taupe in light mode, graphite in dark mode. */
export const NEUTRAL_PALETTES = [
  'salp',
  'taupe',
  'slate',
  'gray',
  'zinc',
  'neutral',
  'stone',
  'mauve',
  'olive',
  'mist'
] as const
export type AccentPalette = (typeof ACCENT_PALETTES)[number]
export type NeutralPalette = (typeof NEUTRAL_PALETTES)[number]
const DEFAULT_ACCENT: AccentPalette = 'orange'
const DEFAULT_NEUTRAL: NeutralPalette = 'salp'

/** Gallery previews change palette inputs; the shared stylesheet owns semantic colors. */
export function useWorkbenchTheme() {
  const element = document.documentElement
  const scope = createThemeScope(document)
  const [accent, setAccent] = createSignal<AccentPalette>(DEFAULT_ACCENT)
  const [neutral, setNeutral] = createSignal<NeutralPalette>(DEFAULT_NEUTRAL)
  const [mode, setMode] = createSignal<'light' | 'dark'>(
    element.classList.contains('dark') ? 'dark' : 'light'
  )
  createEffect(
    () => ({ accent: accent(), neutral: neutral(), mode: mode() }),
    preview => {
      const palettes: Record<string, Record<string, string>> = { primary: colors[preview.accent] }
      if (preview.neutral !== 'salp') palettes.neutral = colors[preview.neutral]
      scope.apply({ mode: preview.mode, palettes })
    }
  )
  onSettled(() => () => scope.dispose())
  return {
    accent,
    setAccent,
    neutral,
    setNeutral,
    mode,
    toggleMode: () => setMode(previous => (previous === 'dark' ? 'light' : 'dark')),
    reset: () => {
      setAccent(DEFAULT_ACCENT)
      setNeutral(DEFAULT_NEUTRAL)
    }
  }
}
export type WorkbenchTheme = ReturnType<typeof useWorkbenchTheme>

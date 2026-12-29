const COLORS = {
  text: '--salp-text',
  muted: '--salp-text-muted',
  dimmed: '--salp-text-dimmed',
  accent: '--salp-accent',
  success: '--salp-success',
  danger: '--salp-danger',
  warning: '--salp-warning',
  info: '--salp-info',
  card: '--salp-graph-node',
  border: '--salp-border',
  grid: '--salp-graph-grid'
} as const

export type GraphColors = Readonly<Record<keyof typeof COLORS, string>>

/**
 * Reads the colors of the application for a graph of Catena, which can also be drawn by a GPU.
 * `meaning` tells which of them its kinds, pins and wires have, and can read others with `read`.
 */
export function readGraphTheme<T>(
  parent: HTMLElement,
  meaning: (colors: GraphColors, read: (color: string) => string) => T
) {
  const probe = document.createElement('span')
  probe.style.display = 'none'
  parent.append(probe)
  const style = getComputedStyle(probe)
  const read = (color: string) => {
    probe.style.color = ''
    probe.style.color = color
    return style.color || 'gray'
  }
  const colors = Object.fromEntries(
    Object.entries(COLORS).map(([name, variable]) => [name, read(`var(${variable})`)])
  ) as GraphColors
  const header = read('color-mix(in srgb, var(--salp-text) 7%, var(--salp-graph-node))')
  probe.style.fontFamily = 'var(--salp-font)'
  const font = style.fontFamily || 'sans-serif'
  const own = meaning(colors, read)
  probe.remove()
  const { text, muted, accent, warning, card, border, grid } = colors
  return { ...own, font, card, header, border, text, muted, accent, warning, grid }
}

/** Runs when the colors of the application may have changed. */
export function watchGraphTheme(changed: () => void): () => void {
  const observer = new MutationObserver(changed)
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme']
  })
  const scheme = matchMedia('(prefers-color-scheme: dark)')
  scheme.addEventListener('change', changed)
  return () => {
    observer.disconnect()
    scheme.removeEventListener('change', changed)
  }
}

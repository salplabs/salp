import type { Theme } from '@salpland/catena'

const COLORS = {
  text: '--salp-text',
  muted: '--salp-text-muted',
  accent: '--salp-accent',
  success: '--salp-success',
  danger: '--salp-danger',
  warning: '--salp-warning',
  info: '--salp-info',
  card: '--salp-graph-node',
  border: '--salp-border',
  grid: '--salp-graph-grid'
} as const

/** Reads the colors of the application, as every backend can draw them. */
export function flowTheme(parent: HTMLElement): Theme {
  const probe = document.createElement('span')
  probe.style.display = 'none'
  parent.append(probe)
  const style = getComputedStyle(probe)
  const read = (name: string) => {
    probe.style.color = name
    return style.color || 'gray'
  }
  const color = Object.fromEntries(
    Object.entries(COLORS).map(([name, variable]) => [name, read(`var(${variable})`)])
  ) as Record<keyof typeof COLORS, string>
  const header = read('color-mix(in srgb, var(--salp-text) 7%, var(--salp-graph-node))')
  probe.style.fontFamily = 'var(--salp-font)'
  const font = style.fontFamily || 'sans-serif'
  probe.remove()
  const { accent, danger, info, muted, success, warning } = color
  return {
    // Default components, component, group, event, steps, mentioned.
    kinds: [muted, info, success, warning, accent, muted],
    // None, event, group, steps, response, trigger, event, added, removed, steps.
    pins: [muted, warning, success, accent, warning, info, warning, success, danger, accent],
    // Triggers, adds, removes, continues.
    wires: [warning, success, danger, accent],
    dashed: [false, false, true, false],
    font,
    card: color.card,
    header,
    border: color.border,
    text: color.text,
    muted,
    accent,
    warning,
    grid: color.grid
  }
}

/** Runs when the colors of the application may have changed. */
export function watchTheme(changed: () => void): () => void {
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

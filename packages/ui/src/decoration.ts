/** Semantic decorations shared by trees, tabs, diagnostics and extension rows. */
export type DecorationTone =
  | 'muted'
  | 'accent'
  | 'success'
  | 'warning'
  | 'danger'
  | 'info'
  | 'conflict'
const decorationColors: Record<DecorationTone, string> = {
  muted: 'var(--salp-text-muted)',
  accent: 'var(--salp-accent)',
  success: 'var(--salp-success)',
  warning: 'var(--salp-warning)',
  danger: 'var(--salp-danger)',
  info: 'var(--salp-info)',
  conflict: 'var(--salp-conflict)'
}
export function decorationColor(tone: DecorationTone): string {
  return decorationColors[tone]
}

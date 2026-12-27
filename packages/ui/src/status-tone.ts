export type AgentStatusTone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger'

/** The dot of a status, wherever it shows. */
export const STATUS_TONES: Record<AgentStatusTone, string> = {
  neutral: 'bg-[var(--salp-text-dimmed)]',
  accent: 'bg-[var(--salp-accent)]',
  info: 'bg-[var(--salp-info)]',
  success: 'bg-[var(--salp-success)]',
  warning: 'bg-[var(--salp-warning)]',
  danger: 'bg-[var(--salp-danger)]'
}

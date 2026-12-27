import { graphStyles } from '@salpland/ui'

export const flowStyles = {
  panel: graphStyles.panel,
  row: 'flex w-full min-w-0 items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-[var(--salp-text)] outline-none hover:bg-[var(--salp-state-hover)] hover:shadow-[var(--salp-shadow-raised)] focus-visible:bg-[var(--salp-state-focus)] disabled:pointer-events-none disabled:opacity-40',
  label: 'text-2xs font-semibold text-[var(--salp-text-muted)]',
  section: 'space-y-3 p-3',
  stat: 'rounded-lg bg-[var(--salp-surface-elevated)] p-2 text-xs text-[var(--salp-text-muted)]'
} as const

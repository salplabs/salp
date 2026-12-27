const motion =
  'transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none'
const recording =
  'data-[recording]:border-solid data-[recording]:border-[var(--salp-accent)] data-[recording]:bg-[color-mix(in_srgb,var(--salp-accent)_10%,transparent)] data-[recording]:text-[var(--salp-text-highlighted)]'

export const shortcutChipStyles = {
  /** One pill per shortcut, so its remove button visibly belongs to it. */
  chip: `salp-shortcut-chip group/shortcut inline-flex h-7 flex-none items-center rounded-md border border-[var(--salp-border)] bg-[var(--salp-surface-elevated)] text-xs text-[var(--salp-text)] ${recording} ${motion}`,
  chipKeys: `inline-flex h-full cursor-pointer select-none items-center gap-1 rounded-md ps-1.5 pe-1.5 outline-none hover:bg-[var(--salp-state-hover)] focus-visible:bg-[var(--salp-state-focus)] group-data-[removable]/shortcut:pe-1 ${motion}`,
  chipRemove: `me-0.5 grid size-5 flex-none cursor-pointer place-items-center rounded-sm text-[var(--salp-text-dimmed)] outline-none hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-danger)] focus-visible:bg-[var(--salp-state-focus)] focus-visible:text-[var(--salp-danger)] [&_.salp-icon]:size-3 ${motion}`,
  /**
   * Dashed and empty, so adding never looks like a shortcut or its remove button.
   * The labelled variant for unbound commands stays quiet until hovered.
   */
  add: `salp-shortcut-add inline-flex h-7 min-w-7 flex-none cursor-pointer select-none items-center justify-center gap-1 rounded-md border border-dashed border-[var(--salp-border-accented)] px-1.5 text-xs text-[var(--salp-text-muted)] outline-none hover:border-[var(--salp-text-dimmed)] hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-text-highlighted)] focus-visible:bg-[var(--salp-state-focus)] data-[text]:not-hover:not-focus-visible:border-transparent [&>.salp-icon]:size-3.5 ${recording} ${motion}`,
  dot: 'size-1.5 flex-none rounded-full bg-[var(--salp-accent)] motion-safe:animate-[salp-pulse_1.2s_ease-in-out_infinite]',
  placeholder: 'text-[var(--salp-accent)]',
  pending: 'text-[var(--salp-text-dimmed)]'
} as const

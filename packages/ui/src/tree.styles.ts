/** Shared tree appearance; behavior and semantic row attributes live in VirtualTree. */
export const treeStyles = {
  root: 'salp-tree group/tree',
  row: 'salp-tree-row salp-sidebar-row group/tree-row group/sidebar-row relative mx-1.5 flex h-full min-w-0 cursor-pointer select-none items-center rounded-md px-1 text-ui leading-5 text-[var(--salp-text)] transition-[background-color,color,box-shadow] duration-100 motion-reduce:transition-none group-data-[moved]/tree-item:transition-none hover:bg-[var(--salp-state-hover)] data-[selected]:bg-[var(--salp-state-selected)] data-[selected]:shadow-[var(--salp-shadow-raised)] data-[selected]:hover:bg-[var(--salp-state-selected-hover)] group-focus-visible/tree-item:bg-[var(--salp-state-focus)] group-focus-visible/tree-item:shadow-[var(--salp-shadow-raised)] data-[drop-target]:bg-[var(--salp-state-focus)] data-[dimmed]:opacity-55 data-[disabled]:cursor-default data-[disabled]:opacity-45',
  /** Two-line panel rows share the command palette's spacing and selected treatment. */
  panelRow:
    'salp-panel-list-row group/tree-row group/sidebar-row relative mx-1.5 flex h-full min-w-0 cursor-pointer select-none items-center gap-3 rounded-md px-3 text-ui text-[var(--salp-text)] transition-[background-color,color,box-shadow] duration-100 motion-reduce:transition-none group-data-[moved]/tree-item:transition-none hover:bg-[var(--salp-state-hover)] data-[selected]:bg-[var(--salp-state-selected)] data-[selected]:text-[var(--salp-state-text)] data-[selected]:shadow-[var(--salp-shadow-raised)] data-[selected]:hover:bg-[var(--salp-state-selected-hover)] group-focus-visible/tree-item:bg-[var(--salp-state-focus)] group-focus-visible/tree-item:shadow-[var(--salp-shadow-raised)] data-[dimmed]:opacity-55 data-[disabled]:cursor-default data-[disabled]:opacity-45',
  panelContent: 'salp-panel-list-content flex min-w-0 flex-1 items-center',
  indent:
    'salp-tree-indent h-full shrink-0 [background-image:linear-gradient(to_right,color-mix(in_srgb,var(--salp-divider-color)_25%,transparent)_1px,transparent_1px)] [background-repeat:repeat-x]',
  indicator:
    'salp-tree-indicator group/twistie flex size-4 shrink-0 items-center justify-center text-[var(--salp-text-muted)] data-[state=hidden]:hidden',
  // `transform`, because the browser can't turn an `<svg>` by `rotate` without the main thread.
  twistie:
    'hidden size-3.5 shrink-0 transition-transform duration-[var(--salp-motion-normal)] ease-[var(--salp-ease)] motion-reduce:transition-none group-data-[moved]/tree-item:transition-none group-data-[state=closed]/twistie:block group-data-[state=open]/twistie:block group-data-[state=open]/twistie:[transform:rotate(90deg)]',
  icon: 'salp-tree-icon ml-0.5 shrink-0',
  iconTone:
    'text-[var(--salp-text-muted)] group-data-[selected]/tree-row:text-[var(--salp-text-highlighted)] group-focus-visible/tree-item:text-[var(--salp-text-highlighted)]',
  content: 'salp-tree-content ml-1.5 flex min-w-0 flex-1 items-center gap-1.5 py-px',
  label:
    'salp-tree-label truncate font-normal text-[var(--tree-label-tone,inherit)] group-data-[selected]/tree-row:text-[var(--salp-text-highlighted)] group-focus-visible/tree-item:text-[var(--salp-text-highlighted)] data-[preview]:italic data-[deleted]:line-through',
  /** Gives up its space before the label starts to truncate. */
  description:
    'salp-tree-description min-w-0 shrink-[999] truncate text-xs text-[var(--salp-text-dimmed)]',
  actions: 'salp-tree-actions ml-1 flex empty:hidden shrink-0 items-center gap-px',
  actionSlot:
    'salp-tree-action-slot relative inline-flex size-[var(--tree-action-size)] shrink-0 items-center justify-center',
  actionSize: {
    '2xs': '[--tree-action-size:1.25rem]',
    xs: '[--tree-action-size:1.25rem]',
    sm: '[--tree-action-size:1.75rem]',
    md: '[--tree-action-size:2rem]',
    lg: '[--tree-action-size:2.25rem]',
    xl: '[--tree-action-size:2.5rem]'
  },
  actionButton:
    'salp-tree-action-button size-[var(--tree-action-size)]! min-h-[var(--tree-action-size)]!',
  actionPlaceholder:
    'salp-tree-action-placeholder pointer-events-none absolute inset-0 flex items-center justify-center group-hover/tree-row:hidden group-focus-within/tree-row:hidden',
  decorations:
    'salp-tree-decorations ml-1 flex empty:hidden shrink-0 items-center gap-1 text-2xs font-medium tabular-nums',
  match: 'px-0!'
} as const

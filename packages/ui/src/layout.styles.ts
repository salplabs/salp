/** Static Tailwind layout recipes; the salp-* names remain stable DOM hooks. */
export const TOOLBAR =
  'salp-toolbar flex min-h-8 flex-none items-center gap-1.5 p-0 data-[orientation=vertical]:flex-col data-[orientation=vertical]:items-stretch'
export const SIDEBAR =
  'salp-sidebar flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--salp-surface)]'
export const WORKBENCH =
  'salp-workbench flex h-full min-h-0 min-w-0 flex-col overflow-hidden text-[var(--salp-text)]'
export const PANEL =
  'salp-panel flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--salp-surface)]'
export const PANEL_HEADER =
  'salp-panel-header flex min-h-10 flex-none items-center justify-between gap-2 border-b border-[var(--salp-divider-color,var(--salp-border))] px-3 py-2'
export const PANEL_TITLE =
  'salp-panel-title truncate text-ui font-semibold text-[var(--salp-text-highlighted)]'
export const PANEL_DESCRIPTION =
  'salp-panel-description truncate text-xs text-[var(--salp-text-muted)]'
export const PANEL_FOOTER =
  'salp-panel-footer flex-none border-t border-[var(--salp-divider-color,var(--salp-border))] p-3'
export const SCROLL_AREA =
  'salp-scroll-area min-h-0 min-w-0 overscroll-contain outline-none [scrollbar-width:thin] [scrollbar-color:var(--salp-border-accented)_transparent] focus-visible:bg-[color-mix(in_srgb,var(--salp-state-focus)_30%,var(--salp-surface))] focus-visible:shadow-[inset_0_2px_0_var(--salp-state-focus)]'
export const SCROLL_ORIENTATION = {
  vertical: 'overflow-x-hidden overflow-y-auto',
  horizontal: 'overflow-x-auto overflow-y-hidden',
  both: 'overflow-auto'
} as const
export const DIVIDER =
  'salp-divider group/divider relative flex flex-none items-center text-[var(--salp-text-dimmed)]'
export const DIVIDER_ORIENTATION = {
  horizontal:
    'w-full flex-row gap-3 data-[inset]:mx-[var(--salp-divider-inset,0.75rem)] data-[inset]:w-[calc(100%_-_var(--salp-divider-inset,0.75rem)_*_2)]',
  // A toolbar-sized line centered on the cross axis; `stretch` spans the full height of its row.
  vertical:
    'h-5 min-h-4 w-auto flex-col gap-2 self-center data-[stretch]:h-auto data-[stretch]:self-stretch data-[inset]:my-[var(--salp-divider-inset,0.75rem)] data-[inset]:h-[calc(100%_-_var(--salp-divider-inset,0.75rem)_*_2)] data-[inset]:self-stretch'
} as const
export const DIVIDER_SPACING = {
  horizontal: { none: 'my-0', xs: 'my-1', sm: 'my-2', md: 'my-4', lg: 'my-6' },
  vertical: { none: 'mx-0', xs: 'mx-1', sm: 'mx-2', md: 'mx-4', lg: 'mx-6' }
} as const
export const DIVIDER_LINE =
  'salp-divider-line flex-1 bg-[var(--salp-divider-color,var(--salp-border))] group-data-[orientation=horizontal]/divider:h-px group-data-[orientation=horizontal]/divider:min-w-2 group-data-[orientation=vertical]/divider:w-px group-data-[orientation=vertical]/divider:min-h-2'
export const DIVIDER_CONTENT =
  'salp-divider-content inline-flex flex-none items-center justify-center gap-2 text-xs leading-5 font-medium [&>.salp-icon]:size-3.5'
export const RESIZE_HANDLE =
  'salp-resize-handle group/resize relative z-[5] flex-none w-[var(--salp-resize-thickness,6px)] data-[orientation=vertical]:h-[var(--salp-resize-thickness,6px)] data-[orientation=vertical]:w-auto touch-none cursor-col-resize select-none border-0 bg-transparent outline-none data-[orientation=vertical]:cursor-row-resize data-[disabled]:pointer-events-none focus-visible:bg-[var(--salp-state-focus)]'
export const RESIZE_GRIP =
  'salp-resize-handle-grip pointer-events-none absolute inset-x-0.5 inset-y-[20%] rounded-full bg-[var(--salp-accent)] opacity-0 transition-opacity duration-[var(--salp-motion-fast)] motion-reduce:transition-none group-data-[orientation=vertical]/resize:inset-x-[20%] group-data-[orientation=vertical]/resize:inset-y-0.5 group-hover/resize:opacity-65 group-focus-visible/resize:opacity-65 group-data-[resizing]/resize:opacity-65 group-data-[dragging]/resize:opacity-65'

export const RESIZE_GUTTER =
  'salp-resize-handle salp-resize-handle-gutter group/resize relative z-20 flex-none touch-none cursor-col-resize select-none border-0 bg-transparent p-0 outline-none w-[var(--salp-resize-thickness,6px)] data-[orientation=vertical]:h-[var(--salp-resize-thickness,6px)] data-[orientation=vertical]:w-auto data-[orientation=vertical]:cursor-row-resize data-[disabled]:pointer-events-none'
export const RESIZE_GUTTER_GRIP =
  'salp-resize-handle-grip pointer-events-none absolute top-1/2 left-1/2 h-8 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-transparent transition-colors duration-[var(--salp-motion-fast)] motion-reduce:transition-none group-data-[orientation=vertical]/resize:h-0.5 group-data-[orientation=vertical]/resize:w-8 group-hover/resize:bg-[color-mix(in_srgb,var(--salp-accent)_60%,transparent)] group-active/resize:bg-[color-mix(in_srgb,var(--salp-accent)_60%,transparent)] group-focus-visible/resize:bg-[color-mix(in_srgb,var(--salp-accent)_60%,transparent)] group-data-[resizing]/resize:bg-[color-mix(in_srgb,var(--salp-accent)_60%,transparent)] group-data-[dragging]/resize:bg-[color-mix(in_srgb,var(--salp-accent)_60%,transparent)]'

const focus =
  'outline-none focus-visible:bg-[var(--salp-state-focus)] focus-visible:text-[var(--salp-state-text)] focus-visible:shadow-[var(--salp-shadow-raised)]'
const floating =
  'z-[110] max-w-[min(30rem,var(--available-width,calc(100vw-1rem)))] max-h-[var(--available-height,calc(100dvh-1rem))] rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] p-1 text-ui leading-5 text-[var(--salp-text)] [font-family:var(--salp-font)] shadow-[var(--salp-shadow-overlay)] outline-none origin-[var(--transform-origin,center)] motion-safe:animate-[salp-overlay-in_var(--salp-motion-normal)_var(--salp-ease-out)]'

export const overlayStyles = {
  dialogLayer:
    'pointer-events-none fixed inset-0 m-0 size-full max-h-none max-w-none overflow-visible border-0 bg-transparent p-0 text-inherit',
  dialogOverlay:
    'salp-dialog-overlay pointer-events-auto fixed inset-0 bg-[color-mix(in_oklab,var(--salp-color-neutral-950)_42%,transparent)] backdrop-blur-[3px] dark:bg-black/55 motion-safe:animate-[salp-fade-in_var(--salp-motion-normal)_var(--salp-ease)] motion-safe:data-[closed]:animate-[salp-fade-out_var(--salp-motion-fast)_var(--salp-ease)_forwards] data-[closed]:pointer-events-none',
  dialog:
    'salp-dialog pointer-events-auto fixed inset-0 m-auto flex h-fit max-h-[calc(100dvh-1.5rem)] w-[min(40rem,calc(100%-1.5rem))] flex-col overflow-visible rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] text-[length:var(--salp-text-size)] leading-normal text-[var(--salp-text)] [font-family:var(--salp-font)] shadow-[var(--salp-shadow-dialog)] outline-none origin-center motion-safe:animate-[salp-dialog-in_var(--salp-motion-slow)_var(--salp-ease-out)] motion-safe:data-[closed]:animate-[salp-dialog-out_var(--salp-motion-fast)_var(--salp-ease)_forwards] md:max-h-[calc(100dvh-3rem)] data-[size=sm]:w-[min(28rem,calc(100%-1.5rem))] data-[size=lg]:w-[min(56rem,calc(100%-1.5rem))] data-[size=xl]:w-[min(72rem,calc(100%-1.5rem))] data-[size=full]:h-[calc(100dvh-1.5rem)] data-[size=full]:w-[calc(100%-1.5rem)] md:data-[size=full]:h-[calc(100dvh-3rem)]',
  dialogHeader:
    'salp-dialog-header flex flex-none items-start justify-between gap-4 px-5 pt-5 md:px-6 md:pt-6',
  dialogHeading: 'salp-dialog-heading flex min-w-0 flex-1 flex-col gap-1.5',
  dialogTitle:
    'salp-dialog-title text-base font-semibold leading-6 tracking-[-0.015em] text-[var(--salp-text-highlighted)]',
  dialogDescription:
    'salp-dialog-description text-ui leading-[1.375rem] text-[var(--salp-text-muted)]',
  dialogActions: 'salp-dialog-actions -mt-1 -me-3 inline-flex items-center gap-1',
  dialogClose: `salp-dialog-close -mt-1 -me-1 inline-grid size-7 cursor-pointer select-none place-items-center rounded-md text-[var(--salp-text-dimmed)] hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-text-highlighted)] ${focus} transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none`,
  dialogBody:
    'salp-dialog-body min-h-0 overflow-auto p-5 md:p-6 data-[padding=none]:p-0 data-[padding=none]:md:p-0',
  dialogFooter:
    'salp-dialog-footer flex flex-none justify-end gap-2 rounded-b-xl border-t border-[var(--salp-border)] bg-[color-mix(in_srgb,var(--salp-surface-muted)_40%,transparent)] px-5 py-4 md:px-6',
  popoverTrigger: 'salp-popover-trigger',
  popover: `salp-popover ${floating} motion-safe:data-[closed]:animate-[salp-overlay-out_var(--salp-motion-fast)_var(--salp-ease)_forwards] data-[closed]:pointer-events-none flex min-w-[min(15rem,var(--available-width,calc(100vw-1rem)))] flex-col p-4`,
  popoverBare:
    'salp-popover z-[110] min-h-0 max-h-[var(--available-height,calc(100dvh-1rem))] bg-transparent outline-none origin-[var(--transform-origin,center)]',
  popoverHeader: 'salp-popover-header mb-3.5 flex-none empty:hidden',
  popoverTitle: 'salp-popover-title mb-1.5 font-semibold text-[var(--salp-text-highlighted)]',
  popoverDescription:
    'salp-field-description text-xs leading-[1.125rem] text-[var(--salp-text-muted)]',
  popoverBody: 'salp-popover-body min-h-0 overflow-auto',
  tooltipTrigger: 'salp-tooltip-trigger',
  tooltip:
    'salp-tooltip fixed inset-auto m-0 w-max max-w-[min(20rem,var(--available-width,calc(100vw-1rem)))] rounded-md border border-[var(--salp-border)] bg-[var(--salp-surface)] px-2.5 py-1.5 text-xs font-medium leading-[1.125rem] text-[var(--salp-text)] [font-family:var(--salp-font)] shadow-[var(--salp-shadow-overlay)] origin-(--transform-origin) motion-safe:animate-[salp-overlay-in_var(--salp-motion-fast)_var(--salp-ease-out)]',
  tooltipText: 'salp-tooltip-text',
  tooltipShortcuts: 'salp-tooltip-shortcuts ms-2 inline-flex gap-0.5',
  // Menu bars sit in tight chrome, so compact triggers are a little shorter than an xs button.
  menuTrigger:
    'salp-menu-trigger data-[density=compact]:[--control-height:26px] data-[density=compact]:[--control-padding:0.375rem] data-[density=compact]:[--control-font:0.75rem]',
  menuContent: `salp-menu-content fixed inset-auto m-0 ${floating} min-w-[min(10rem,var(--available-width,calc(100vw-1rem)))] overflow-y-auto`,
  menuGroup: 'salp-menu-group py-0.5',
  menuGroupLabel:
    'salp-menu-group-label px-2 pt-1 pb-0.5 text-2xs font-medium text-[var(--salp-text-dimmed)]',
  menuItem:
    'data-[density=compact]:min-h-7 data-[density=compact]:px-1.5 data-[density=compact]:py-1 data-[density=compact]:text-xs salp-menu-item group/menu-item relative flex min-h-[1.875rem] cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 outline-none transition-[background-color,color,box-shadow] duration-[var(--salp-motion-fast)] data-[highlighted]:bg-[var(--salp-surface-elevated)] focus:bg-[var(--salp-surface-elevated)] aria-expanded:bg-[var(--salp-surface-elevated)] data-[highlighted]:text-[var(--salp-text-highlighted)] focus:text-[var(--salp-text-highlighted)] aria-expanded:text-[var(--salp-text-highlighted)] data-[highlighted]:shadow-[var(--salp-shadow-raised)] focus:shadow-[var(--salp-shadow-raised)] aria-expanded:shadow-[var(--salp-shadow-raised)] data-[disabled]:pointer-events-none data-[disabled]:opacity-45 data-[tone=primary]:text-[var(--salp-accent)] data-[tone=danger]:text-[var(--salp-danger)] data-[tone=warning]:text-[var(--salp-warning)] data-[tone=success]:text-[var(--salp-success)] data-[tone=info]:text-[var(--salp-info)] data-[danger]:text-[var(--salp-danger)] data-[danger]:data-[highlighted]:text-[var(--salp-danger)] data-[danger]:focus:text-[var(--salp-danger)]',
  menuQuickGroup: 'salp-menu-quick min-w-56 px-1 pt-1 pb-0.5',
  menuHeader: 'salp-menu-header flex min-w-0 items-center gap-2.5 px-1.5 pt-0.5 pb-2',
  menuHeaderIcon:
    'grid size-7 flex-none place-items-center rounded-md bg-[var(--salp-surface-muted)] text-[var(--salp-text-muted)]',
  menuHeaderTitle: 'block truncate font-medium text-[var(--salp-text-highlighted)]',
  // Zero width with a full minimum: the detail wraps within the menu instead of widening it.
  menuHeaderDetail:
    'w-0 min-w-full line-clamp-2 break-words text-2xs text-[var(--salp-text-dimmed)]',
  menuQuickBar: 'salp-menu-quick-bar flex items-center gap-0.5',
  menuQuickItem:
    'salp-menu-quick-item grid size-7 flex-none cursor-default place-items-center rounded-md text-[var(--salp-text-muted)] outline-none transition-colors duration-[var(--salp-motion-fast)] data-[highlighted]:bg-[var(--salp-surface-elevated)] focus:bg-[var(--salp-surface-elevated)] aria-expanded:bg-[var(--salp-surface-elevated)] data-[highlighted]:text-[var(--salp-text-highlighted)] focus:text-[var(--salp-text-highlighted)] aria-expanded:text-[var(--salp-text-highlighted)] data-[disabled]:pointer-events-none data-[disabled]:opacity-45 data-[danger]:ms-auto data-[danger]:text-[var(--salp-danger)] data-[danger]:data-[highlighted]:text-[var(--salp-danger)] data-[danger]:focus:text-[var(--salp-danger)]',
  menuIcon:
    'salp-menu-item-icon inline-flex w-4 flex-none items-center justify-center text-[var(--salp-text-muted)] group-data-[highlighted]/menu-item:text-[var(--salp-state-text)] group-focus/menu-item:text-[var(--salp-state-text)] group-aria-expanded/menu-item:text-[var(--salp-state-text)] group-data-[tone=primary]/menu-item:text-[var(--salp-accent)] group-data-[tone=danger]/menu-item:text-[var(--salp-danger)] group-data-[tone=warning]/menu-item:text-[var(--salp-warning)] group-data-[tone=success]/menu-item:text-[var(--salp-success)] group-data-[tone=info]/menu-item:text-[var(--salp-info)] group-data-[danger]/menu-item:text-[var(--salp-danger)] [&_.salp-icon]:size-4',
  menuItemWrapper: 'salp-menu-item-wrapper min-w-0 flex-1',
  menuItemLabel: 'salp-menu-item-label block overflow-hidden text-ellipsis font-[450]',
  menuItemDescription:
    'salp-menu-item-description block text-xs leading-[1.125rem] text-[var(--salp-text-muted)]',
  menuTrailing: 'salp-menu-item-trailing ms-auto flex flex-none items-center gap-1.5',
  menuShortcut:
    'salp-menu-shortcut ms-auto inline-flex items-center gap-0.5 ps-4 text-2xs text-[var(--salp-text-dimmed)]',
  menuIndicator:
    'salp-menu-item-indicator inline-flex flex-none items-center text-[var(--salp-accent)] [&_.salp-icon]:size-4',
  menuSubIndicator:
    'salp-menu-submenu-indicator ms-auto text-[var(--salp-text-dimmed)] [&_.salp-icon]:size-3.5',
  contextTrigger: `salp-context-menu-trigger ${focus}`
} as const

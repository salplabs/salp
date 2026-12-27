/** Static Tailwind variants. Marker classes identify components; they do not style them. */
export const TONE = {
  default: '[--salp-color:var(--salp-text-highlighted)] [--salp-on-color:var(--salp-surface)]',
  primary: '[--salp-color:var(--salp-accent)] [--salp-on-color:var(--salp-text-inverted)]',
  danger: '[--salp-color:var(--salp-danger)] [--salp-on-color:var(--salp-text-inverted)]',
  success: '[--salp-color:var(--salp-success)] [--salp-on-color:var(--salp-text-inverted)]',
  warning: '[--salp-color:var(--salp-warning)] [--salp-on-color:var(--salp-text-inverted)]',
  info: '[--salp-color:var(--salp-info)] [--salp-on-color:var(--salp-text-inverted)]'
} as const

export const CONTROL_SIZE = {
  '2xs':
    '[--control-height:1.25rem] [--control-padding:0.25rem] [--control-leading:1rem] [--control-font:0.625rem] [--control-icon:0.75rem]',
  xs: '[--control-height:1.5rem] [--control-padding:0.5rem] [--control-font:0.75rem] [--control-icon:0.875rem]',
  sm: '[--control-height:1.75rem] [--control-padding:0.625rem] [--control-font:0.75rem] [--control-icon:1rem]',
  md: '[--control-height:2rem] [--control-padding:0.625rem] [--control-font:0.875rem] [--control-icon:1rem]',
  lg: '[--control-height:2.25rem] [--control-padding:0.75rem] [--control-font:0.875rem] [--control-icon:1.125rem]',
  xl: '[--control-height:2.5rem] [--control-padding:0.875rem] [--control-font:1rem] [--control-icon:1.25rem]'
} as const

export const ICON =
  'salp-icon inline-flex size-[var(--salp-icon-size,1em)] flex-none items-center justify-center align-middle leading-none [&>svg]:block [&>svg]:size-full'
export const SPINNER =
  'salp-spinner inline-flex size-[1em] flex-none items-center justify-center motion-reduce:opacity-65 [&>svg]:size-full [&>svg]:origin-center [&>svg]:[transform-box:fill-box] [&>svg]:will-change-transform [&>svg]:animate-[salp-spin_800ms_linear_infinite] motion-reduce:[&>svg]:animate-none'
export const BUTTON =
  'salp-button relative inline-flex min-h-[var(--control-height)] flex-none cursor-pointer select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-[var(--control-padding)] py-0 align-middle [font-family:var(--salp-font)] text-[length:var(--control-font)] leading-[var(--control-leading,1.25rem)] font-medium no-underline outline-none transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-[var(--salp-ease)] motion-reduce:transition-none focus-visible:shadow-[var(--salp-shadow-raised)] enabled:active:shadow-[inset_0_1px_2px_rgb(0_0_0_/_0.06)] disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-55 aria-disabled:cursor-not-allowed aria-disabled:opacity-55 data-[block]:flex data-[block]:w-full data-[square]:w-[var(--control-height)] data-[square]:p-1'
// A ghost button that opens a menu or popover shows it's open; disclosure toggles, which also
// report aria-expanded, have no popup and stay flat. Keys shown on a solid button take its text
// colour, so they read as part of the label.
export const BUTTON_VARIANT = {
  solid:
    'border-transparent bg-[var(--salp-color)] text-[var(--salp-on-color)] shadow-[var(--salp-shadow-solid)] enabled:hover:bg-[color-mix(in_oklab,var(--salp-color)_90%,white)] enabled:active:bg-[color-mix(in_oklab,var(--salp-color)_92%,black)] enabled:active:shadow-[inset_0_1px_2px_rgb(0_0_0_/_0.18)] focus-visible:bg-[color-mix(in_oklab,var(--salp-color)_88%,black)] [&_.salp-kbd]:border-[color-mix(in_srgb,var(--salp-on-color)_40%,transparent)] [&_.salp-kbd]:bg-[color-mix(in_srgb,var(--salp-on-color)_16%,transparent)] [&_.salp-kbd]:text-[var(--salp-on-color)] [&_.salp-kbd]:shadow-none',
  outline:
    'border-[color-mix(in_srgb,var(--salp-color)_45%,transparent)] bg-[var(--salp-surface)] text-[var(--salp-color)] enabled:hover:bg-[color-mix(in_srgb,var(--salp-color)_14%,transparent)] focus-visible:bg-[color-mix(in_srgb,var(--salp-color)_18%,transparent)] data-[tone=default]:border-[var(--salp-border-accented)] data-[tone=default]:text-[var(--salp-text)] data-[tone=default]:enabled:hover:bg-[var(--salp-state-hover)] data-[tone=default]:focus-visible:bg-[var(--salp-state-focus)] data-[active]:bg-[color-mix(in_srgb,var(--salp-color)_14%,transparent)]',
  soft: 'border-transparent bg-[color-mix(in_srgb,var(--salp-color)_10%,transparent)] text-[var(--salp-color)] enabled:hover:bg-[color-mix(in_srgb,var(--salp-color)_14%,transparent)] enabled:hover:shadow-[var(--salp-shadow-raised)] focus-visible:bg-[color-mix(in_srgb,var(--salp-color)_18%,transparent)] data-[tone=default]:bg-[var(--salp-surface-elevated)] data-[tone=default]:text-[var(--salp-text)] data-[tone=default]:enabled:hover:bg-[var(--salp-state-hover)] data-[tone=default]:focus-visible:bg-[var(--salp-state-focus)] data-[active]:bg-[color-mix(in_srgb,var(--salp-color)_14%,transparent)]',
  subtle:
    'border-[color-mix(in_srgb,var(--salp-color)_22%,transparent)] bg-[color-mix(in_srgb,var(--salp-color)_10%,transparent)] text-[var(--salp-color)] enabled:hover:bg-[color-mix(in_srgb,var(--salp-color)_14%,transparent)] enabled:hover:shadow-[var(--salp-shadow-raised)] focus-visible:bg-[color-mix(in_srgb,var(--salp-color)_18%,transparent)] data-[tone=default]:border-[var(--salp-border)] data-[tone=default]:bg-[var(--salp-surface-elevated)] data-[tone=default]:text-[var(--salp-text)] data-[tone=default]:enabled:hover:bg-[var(--salp-state-hover)] data-[tone=default]:focus-visible:bg-[var(--salp-state-focus)] data-[active]:bg-[color-mix(in_srgb,var(--salp-color)_14%,transparent)]',
  ghost:
    'border-transparent bg-transparent text-[var(--salp-color)] enabled:hover:bg-[color-mix(in_srgb,var(--salp-color)_14%,transparent)] enabled:hover:shadow-[var(--salp-shadow-raised)] focus-visible:bg-[color-mix(in_srgb,var(--salp-color)_18%,transparent)] data-[tone=default]:enabled:hover:bg-[var(--salp-state-frost-hover)] data-[tone=default]:enabled:hover:shadow-[var(--salp-state-frost-edge),var(--salp-shadow-raised)] data-[tone=default]:enabled:hover:backdrop-blur-md data-[tone=default]:focus-visible:bg-[var(--salp-state-focus)] data-[active]:bg-[color-mix(in_srgb,var(--salp-color)_14%,transparent)] [&[aria-haspopup]:not([aria-haspopup=false])[aria-expanded=true]]:bg-[color-mix(in_srgb,var(--salp-color)_14%,transparent)] data-[tone=default]:[&[aria-haspopup]:not([aria-haspopup=false])[aria-expanded=true]]:bg-[var(--salp-state-frost-active)] data-[tone=default]:[&[aria-haspopup]:not([aria-haspopup=false])[aria-expanded=true]]:shadow-[var(--salp-state-frost-edge),var(--salp-shadow-raised)] data-[tone=default]:[&[aria-haspopup]:not([aria-haspopup=false])[aria-expanded=true]]:backdrop-blur-md data-[tone=default]:[&[aria-haspopup]:not([aria-haspopup=false])[aria-expanded=true]]:text-[var(--salp-state-text)]',
  link: 'border-transparent bg-transparent text-[var(--salp-color)] shadow-none data-[variant=link]:px-0 enabled:hover:text-[var(--salp-color)] enabled:hover:underline focus-visible:bg-[color-mix(in_srgb,var(--salp-color)_12%,transparent)] focus-visible:underline underline-offset-3 data-[tone=default]:text-[var(--salp-text-muted)] data-[tone=default]:focus-visible:bg-[var(--salp-state-focus)]'
} as const
export const BUTTON_ADORNMENT =
  'inline-flex flex-none items-center justify-center [&>.salp-icon]:size-[var(--control-icon)] [&>.salp-spinner]:size-[var(--control-icon)]'
export const LOADING_ICON =
  'salp-button-loading-icon animate-[salp-spin_800ms_linear_infinite] motion-reduce:animate-none'

export const BADGE =
  'salp-badge inline-flex shrink-0 items-center gap-1 whitespace-nowrap [font-family:var(--salp-font)] leading-4 font-medium [&>.salp-icon]:size-[0.8125rem]'
export const BADGE_FRAME = 'rounded border data-[square]:px-1'
export const BADGE_SIZE = {
  xs: 'min-h-4 px-1 py-0 text-3xs',
  sm: 'min-h-5 px-1.5 py-0.5 text-2xs',
  md: 'min-h-5 px-2 py-0.5 text-xs',
  lg: 'min-h-6 px-2.5 py-1 text-ui',
  xl: 'min-h-6 px-2.5 py-1 text-ui'
} as const
export const BADGE_VARIANT = {
  solid: 'border-transparent bg-[var(--salp-color)] text-[var(--salp-on-color)]',
  soft: 'border-transparent bg-[color-mix(in_srgb,var(--salp-color)_10%,transparent)] text-[var(--salp-color)]',
  outline:
    'border-[color-mix(in_srgb,var(--salp-color)_35%,transparent)] bg-transparent text-[var(--salp-color)]',
  subtle:
    'border-[color-mix(in_srgb,var(--salp-color)_20%,transparent)] bg-[color-mix(in_srgb,var(--salp-color)_10%,transparent)] text-[var(--salp-color)]'
} as const

export const ALERT =
  'salp-alert flex items-start gap-3 rounded-lg border p-4 [font-family:var(--salp-font)] text-[length:var(--salp-text-size)] leading-normal max-sm:data-[orientation=horizontal]:flex-wrap'
export const ALERT_VARIANT = {
  solid: 'border-transparent bg-[var(--salp-color)] text-[var(--salp-on-color)]',
  soft: 'border-transparent bg-[color-mix(in_srgb,var(--salp-color)_8%,var(--salp-surface))] text-[var(--salp-color)]',
  outline:
    'border-[color-mix(in_srgb,var(--salp-color)_30%,transparent)] bg-[var(--salp-surface)] text-[var(--salp-color)]',
  subtle:
    'border-[color-mix(in_srgb,var(--salp-color)_20%,transparent)] bg-[color-mix(in_srgb,var(--salp-color)_8%,var(--salp-surface))] text-[var(--salp-color)]'
} as const
export const ALERT_ACTIONS = 'salp-alert-actions flex flex-wrap items-center gap-2'

export const CARD = 'salp-card group/card min-w-0 overflow-hidden rounded-xl border'
export const CARD_VARIANT = {
  outline:
    'text-[var(--salp-text)] border-[var(--salp-border)] bg-[var(--salp-surface)] shadow-[var(--salp-shadow-sm)]',
  soft: 'text-[var(--salp-text)] border-transparent bg-[var(--salp-surface-muted)] shadow-none',
  subtle:
    'text-[var(--salp-text)] border-[var(--salp-border-accented)] bg-[var(--salp-surface-elevated)] shadow-[var(--salp-shadow-sm)]',
  solid:
    'border-transparent bg-[var(--salp-text-highlighted)] text-[var(--salp-surface)] shadow-[var(--salp-shadow-sm)]'
} as const
export const CARD_HEADER =
  'salp-card-header flex items-start justify-between gap-4 border-b border-[var(--salp-divider-color,var(--salp-border))] p-5'
export const CARD_TITLE =
  'salp-card-title text-sm leading-6 font-semibold tracking-[-0.01em] text-[var(--salp-text-highlighted)] group-data-[variant=solid]/card:text-inherit'
export const CARD_DESCRIPTION =
  'salp-card-description mt-0.5 text-ui leading-[1.35rem] text-[var(--salp-text-muted)] group-data-[variant=solid]/card:text-inherit'
export const CARD_FOOTER =
  'salp-card-footer border-t border-[var(--salp-divider-color,var(--salp-border))] bg-[color-mix(in_srgb,var(--salp-surface-muted)_35%,transparent)] p-5'
// A slow highlight sweep reads as loading without the whole block blinking.
export const SKELETON =
  'salp-skeleton min-h-4 rounded bg-[var(--salp-surface-accented)] bg-[linear-gradient(90deg,transparent_25%,var(--salp-shimmer)_50%,transparent_75%)] bg-[length:200%_100%] bg-no-repeat motion-safe:animate-[salp-shimmer_1.8s_var(--salp-ease)_infinite] data-[circle]:rounded-full'
export const KBD =
  'salp-kbd inline-flex h-5 min-w-5 items-center justify-center whitespace-nowrap rounded border border-[var(--salp-border-accented)] bg-[var(--salp-surface)] px-1 [font-family:var(--salp-font)] text-3xs leading-none font-medium text-[var(--salp-text-muted)] shadow-[0_1px_0_var(--salp-border)] data-[size=xs]:h-4 data-[size=xs]:min-w-4 data-[size=xs]:text-4xs data-[size=md]:h-6 data-[size=md]:min-w-6 data-[size=md]:text-xs data-[variant=subtle]:bg-[var(--salp-surface-elevated)] data-[variant=soft]:bg-[var(--salp-surface-muted)] data-[variant=solid]:border-transparent data-[variant=solid]:bg-[var(--salp-text-highlighted)] data-[variant=solid]:text-[var(--salp-surface)]'

export const BADGE_PILL = 'min-w-[1.25em] justify-center rounded-full px-1.5 tabular-nums'
const DOT = 'rounded-full bg-[var(--salp-color)]'
export const BADGE_DOT = {
  xs: `${DOT} size-1.5`,
  sm: `${DOT} size-2`,
  md: `${DOT} size-2`,
  lg: `${DOT} size-2.5`,
  xl: `${DOT} size-3`
} as const

export const PROGRESS =
  'salp-progress relative block w-full overflow-hidden rounded-full rtl:-scale-x-100 bg-[color-mix(in_oklab,var(--salp-text)_11%,transparent)] data-[size=xs]:h-0.5 data-[size=sm]:h-1 data-[size=md]:h-1.5 data-[size=lg]:h-2 data-[size=xl]:h-2.5'
export const PROGRESS_TRACK = 'salp-progress-track block size-full'
/** Indeterminate work sweeps a short bar; reduced motion holds a calm partial fill instead. */
export const PROGRESS_INDICATOR =
  'salp-progress-indicator block h-full rounded-full bg-[var(--salp-color)] transition-[width] duration-[var(--salp-motion-slow)] ease-[var(--salp-ease-out)] motion-reduce:transition-none data-indeterminate:w-2/5 data-indeterminate:motion-safe:animate-[salp-progress-indeterminate_1.4s_var(--salp-ease)_infinite] data-indeterminate:motion-reduce:opacity-60'

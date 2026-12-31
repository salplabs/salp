// Full, static utility names let Tailwind discover every shell state and breakpoint.
const column = 'flex min-h-0 min-w-0 flex-col'
const focus =
  'outline-none focus-visible:bg-(--salp-state-focus) focus-visible:text-(--salp-state-text) focus-visible:shadow-(--salp-shadow-raised)'

export const shellStyles = {
  root: 'salp-solid-shell relative flex h-dvh min-h-0 min-w-0 flex-col overflow-hidden text-(--salp-text) font-sans text-xs [background:var(--salp-shell-backdrop)] [&_[hidden]]:hidden! motion-reduce:[&_*]:animate-none! motion-reduce:[&_*]:transition-none! data-[native-mac]:[&_.salp-shell-inline-menu]:hidden data-[native-mac]:[&_.salp-shell-collapsed-menu]:hidden',
  titlebar:
    'salp-shell-titlebar grid grid-cols-[1fr_auto_1fr] min-h-[max(40px,var(--salp-app-toolbar-height,40px))] flex-none items-center gap-4 [padding-inline:max(10px,var(--titlebar-area-x,0px),var(--salp-native-mac-inset,0px))_10px] select-none max-lg:gap-2 max-md:not-data-[native]:min-h-11 max-md:gap-1.5 max-md:not-data-[native]:px-1.5',
  titleLeading:
    'salp-shell-titlebar-leading flex w-max min-w-0 items-center justify-self-start gap-1.5 max-md:gap-0.5',
  titleCenter: 'salp-shell-titlebar-center flex min-w-0 justify-center',
  // ShellTitlebar measures the free middle so the pill stays window-centered without overlapping either side.
  search: 'w-[var(--salp-titlebar-search,26rem)]',
  menuTrigger: 'h-7',
  titleActions:
    'salp-shell-titlebar-actions flex w-max min-w-0 items-center justify-self-end gap-1.5 max-md:gap-1',
  brand: 'salp-shell-brand max-md:hidden',
  brandImage: 'rounded drop-shadow-[0_0_8px_var(--salp-ember)]',
  titleSlash: 'salp-shell-title-slash mx-px -rotate-12 text-(--salp-text-dimmed) max-md:hidden',
  projectSwitcher:
    'salp-shell-project-switcher min-w-0 max-w-56 data-expanded:bg-(--salp-state-frost-active) [&_.salp-button-trailing]:text-(--salp-text-dimmed) max-lg:max-w-48 max-md:max-w-[32vw]',
  projectName: 'text-ui font-semibold tracking-[-.01em] max-md:text-xs',
  projectIcon:
    'salp-shell-project-icon grid size-5 flex-none place-items-center overflow-hidden rounded-md border border-[color-mix(in_oklab,var(--salp-accent)_18%,transparent)] bg-[color-mix(in_oklab,var(--salp-accent)_12%,transparent)] text-3xs text-(--salp-accent) max-md:hidden',
  projectIconSpace: 'grid size-5 flex-none place-items-center max-md:size-auto',
  projectImage: 'size-full object-cover data-pixelated:[image-rendering:pixelated]',
  projectMonogram:
    'salp-shell-project-monogram grid size-full place-items-center text-white [background:radial-gradient(circle_at_30%_20%,oklch(.8_.12_var(--project-hue)/.9),transparent_60%),linear-gradient(135deg,oklch(.64_.17_var(--project-hue)),oklch(.46_.16_calc(var(--project-hue)_+_40)))] [text-shadow:0_1px_2px_rgb(0_0_0/.25)]',
  menubar:
    'salp-shell-menubar salp-shell-inline-menu flex min-w-0 flex-none items-center gap-px [@media(max-width:1180px)]:hidden',
  collapsedMenu: 'salp-shell-collapsed-menu hidden [@media(max-width:1180px)]:block',
  build: 'salp-shell-build flex flex-none items-center gap-1',
  buildMain:
    'salp-shell-build-main group/build-main min-w-19 max-w-56 tabular-nums max-md:min-w-15.5',
  buildProfile:
    'salp-shell-build-profile max-w-36 text-(--salp-text-muted) hover:text-(--salp-text) aria-expanded:text-(--salp-text) [&>span]:truncate max-md:max-w-9 max-md:[&>span]:hidden',
  buildIcon: 'salp-shell-build-icon relative grid size-3.5 place-items-center',
  buildStop: 'salp-shell-build-stop absolute opacity-0 group-hover/build-main:opacity-100',
  buildResult:
    'salp-shell-build-result absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-(--salp-success) shadow-[0_0_0_2px_var(--salp-canvas)] data-[phase=error]:bg-(--salp-danger)',
  layoutToggles: 'salp-shell-layout-toggles flex items-center gap-px max-lg:hidden',
  layoutToggle: 'size-7! text-(--salp-text-dimmed) data-active:text-(--salp-text-toned)',
  windowControls: '-me-2.5 flex h-10 flex-none items-stretch ps-1.5 max-md:-me-1.5',
  windowControl: 'h-full! w-10! rounded-none! max-md:w-7!',
  windowClose: 'hover:bg-[#c42b1c]! hover:text-white!',
  workbench:
    'salp-shell-workbench lg:data-[rail-side=right]:ps-(--salp-shell-gap) lg:data-[rail-side=right]:pe-0 data-[rail-side=right]:[&>.salp-shell-activity]:order-last flex min-h-0 min-w-0 flex-1 overflow-hidden pe-(--salp-shell-gap) max-lg:px-1.5 max-lg:pb-16',
  activity:
    'salp-shell-activity flex w-12 min-w-12 flex-none flex-col items-center justify-between py-1 max-lg:hidden',
  activityMain:
    'salp-shell-activity-main flex min-h-0 w-full flex-col items-center gap-1 overflow-auto px-1.5 py-1.5 [scrollbar-width:none]',
  activityFooter: 'salp-shell-activity-footer flex flex-col items-center gap-1 pt-2',
  navigationButton: `salp-shell-nav-button relative grid size-9 flex-none cursor-pointer place-items-center rounded-lg border border-transparent bg-transparent p-0 text-(--salp-text-muted) transition-[background-color,color,box-shadow] duration-[120ms] not-aria-disabled:hover:bg-(--salp-state-frost-hover) not-aria-disabled:hover:text-(--salp-text-highlighted) data-active:bg-(--salp-surface) data-active:text-(--salp-text-highlighted) data-active:shadow-(--salp-shadow-sm) data-active:not-aria-disabled:hover:bg-(--salp-surface) data-active:not-aria-disabled:hover:text-(--salp-text-highlighted) data-active:focus-visible:text-(--salp-text-highlighted) data-active:[background-image:linear-gradient(var(--salp-accent),var(--salp-accent))] data-active:[background-size:2px_calc(100%_-_1.25rem)] data-active:[background-position:left_center] data-[region=right]:data-active:[background-position:right_center] data-active:bg-no-repeat data-active:bg-origin-border aria-disabled:cursor-default aria-disabled:opacity-40 data-mobile:size-9.5 data-mobile:data-active:shadow-none data-mobile:data-active:[background-image:none] data-mobile:data-active:after:absolute data-mobile:data-active:after:bottom-0.5 data-mobile:data-active:after:h-0.5 data-mobile:data-active:after:w-3 data-mobile:data-active:after:rounded-full data-mobile:data-active:after:bg-(--salp-accent) data-mobile:data-active:after:content-[''] ${focus}`,
  navigationBadge:
    'salp-shell-nav-badge absolute -right-1 -bottom-1 shadow-[0_0_0_2px_var(--salp-canvas)]',
  mobileNavigationBadge: 'right-0! bottom-0!',
  railDivider:
    'salp-shell-rail-divider my-1 h-px w-5! [--salp-divider-color:var(--salp-border-accented)]',
  sidebar: `salp-shell-sidebar salp-shell-island relative ${column} flex-none max-lg:w-full! max-lg:flex-1`,
  /** Covers a region's outlet while the saved project opens; the outlet stays mounted. */
  regionLoading: 'salp-shell-region-loading absolute inset-0 z-10 bg-(--salp-island)',
  sidebarResizer: `salp-shell-sidebar-resizer relative z-20 flex-none`,
  main: `salp-shell-main ${column} flex-1 overflow-visible`,
  surfaces: `salp-shell-surfaces relative ${column} flex-1`,
  surface: `salp-shell-surface salp-shell-island relative ${column} flex-1`,
  editor: `salp-shell-surface salp-shell-editor relative ${column} flex-1`,
  outlet: 'salp-shell-outlet h-full min-h-0 min-w-0',
  sidebarOutlet: 'relative isolate flex-1',
  actionsOutlet: 'flex h-auto! flex-none items-center',
  noticesOutlet: 'h-auto! flex-none',
  outputResizer: `salp-shell-output-resizer relative z-20 flex-none`,
  output: `salp-shell-output salp-shell-island ${column} flex-none`,
  outputHeader:
    'salp-shell-output-header @container/output-header flex min-h-9.5 flex-none items-center gap-1 border-b border-(--salp-island-border) bg-(--salp-island-strip) px-2 py-1',
  outputTabs:
    'salp-shell-output-tabs flex min-w-0 flex-1 items-center gap-0.5 overflow-auto [scrollbar-width:none]',
  tabBadge:
    'salp-shell-tab-badge rounded-full bg-(--salp-surface-accented) px-1 text-4xs data-[tone=error]:bg-[color-mix(in_oklab,var(--salp-danger)_14%,transparent)] data-[tone=error]:text-(--salp-danger)',
  outputActions: 'salp-shell-output-actions flex h-auto flex-none items-center',
  outputContent: 'salp-shell-output-content relative min-h-0 flex-1 overflow-hidden',
  maximizeOutput: 'salp-shell-maximize-output max-lg:hidden',
  // Default-tone status buttons sit dimmed in the bar and light up on hover or terminal activity.
  statusbar:
    'salp-shell-statusbar relative flex min-h-7 flex-none items-center gap-3 py-px px-2.5 text-3xs text-(--salp-text-dimmed) max-lg:gap-2 max-lg:px-2.5 [&_.salp-button[data-tone=default]:not(:hover,[data-live])]:[--salp-color:var(--salp-text-dimmed)]',
  agentDock:
    'salp-shell-agent-dock pointer-events-none absolute inset-y-0 left-1/2 w-0 max-lg:hidden',
  statusSpacer: 'min-w-0 flex-1',
  pendingChord: 'inline-flex flex-none items-center gap-1 whitespace-nowrap empty:hidden',
  statusLabel: 'inline-flex items-center gap-1 [&>.salp-icon]:size-3',
  git: 'salp-shell-git max-md:hidden',
  // Its size does not follow the text, so that a key lays out nothing else.
  cursor:
    'salp-shell-cursor h-lh w-[calc(4.5em+var(--salp-digits)*1ch)] text-right whitespace-nowrap tabular-nums contain-strict max-md:hidden',
  serverStatus: 'salp-shell-server-status',
  connectMinecraft: 'salp-shell-connect-minecraft max-md:hidden',
  leaveWorld: 'salp-shell-leave-world max-md:hidden',
  restartServer: 'salp-shell-restart-server max-md:hidden',
  terminalStatus: 'salp-shell-terminal-status',
  hintsButton: 'salp-shell-hints',
  buildStatus: 'salp-shell-build-status max-md:hidden',
  buildWatching: 'salp-shell-build-watching text-(--salp-text-muted)',
  statusGroup: 'salp-shell-status-group flex min-w-0 flex-none items-center gap-3 max-lg:gap-2',
  statusDivider:
    'salp-shell-status-divider h-3 w-px flex-none bg-(--salp-divider-color) max-md:hidden',
  statusMuted: 'text-(--salp-text-muted)',
  languageFull: 'max-xl:hidden',
  // Other words lie over "ready" and leave the width alone, so nothing beside it moves.
  languageWord:
    'relative data-word:invisible data-word:after:visible data-word:after:absolute data-word:after:left-0 data-word:after:content-[attr(data-word)]',
  // As wide as the spinner, which takes the place of the dot.
  languageSign: 'grid w-[1em] flex-none place-items-center',
  problems: 'salp-shell-problems tabular-nums',
  languageStatus: 'salp-shell-language-status tabular-nums',
  // Room for two digits each, so that the first counts of a project move nothing beside them.
  problemsRoom: 'flex min-w-15 justify-end',
  statusDot:
    'salp-shell-status-dot inline-block size-1.5 flex-none rounded-full bg-(--salp-text-muted) data-[tone=success]:bg-(--salp-success) data-[tone=error]:bg-(--salp-danger) data-[tone=warning]:bg-(--salp-warning)',
  mobileNavigation:
    'salp-shell-mobile-navigation absolute bottom-8.5 left-1/2 z-30 hidden max-w-[calc(100%_-_20px)] -translate-x-1/2 flex-none items-center gap-1 overflow-auto rounded-2xl border border-(--salp-island-border) bg-[color-mix(in_oklab,var(--salp-island)_95%,transparent)] px-2 py-1.5 shadow-lg [scrollbar-width:none] max-lg:flex',
  taskHeader:
    'salp-shell-task-header flex items-center gap-2 border-b border-(--salp-floating-border) py-2 ps-3.5 pe-2',
  taskList: 'salp-shell-task-list max-h-80 overflow-auto p-1.5',
  task: 'salp-shell-task grid grid-cols-[1.75rem_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1.5 rounded-lg px-2 py-2 motion-safe:animate-[salp-rise-in_var(--salp-motion-slow)_var(--salp-ease-out)]',
  taskIcon:
    'salp-shell-task-icon row-span-2 grid size-7 place-items-center self-start rounded-md bg-(--salp-surface-accented) text-(--salp-text-muted) transition-colors duration-(--salp-motion-normal) data-[tone=error]:bg-[color-mix(in_oklab,var(--salp-danger)_14%,transparent)] data-[tone=error]:text-(--salp-danger)',
  taskDetail:
    'salp-shell-task-detail col-span-2 col-start-2 min-w-0 truncate text-xs text-(--salp-text-muted) data-[tone=error]:whitespace-normal data-[tone=error]:break-words data-[tone=error]:text-(--salp-danger)',
  taskEmpty:
    'salp-shell-task-empty flex items-center gap-2 px-2 py-3 text-xs text-(--salp-text-muted) motion-safe:animate-[salp-rise-in_var(--salp-motion-slow)_var(--salp-ease-out)]',
  unsaved:
    'salp-shell-unsaved motion-safe:[&>.salp-shell-status-dot]:animate-[salp-dirty-pulse_var(--salp-motion-slow)_var(--salp-ease)] inline-flex flex-none items-center gap-1.5 text-(--salp-warning) max-md:hidden'
} as const

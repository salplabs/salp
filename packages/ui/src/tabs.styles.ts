const focus =
  'outline-none focus-visible:bg-[var(--salp-tab-focus)] focus-visible:text-[var(--salp-state-text)]'
export const tabStyles = {
  root: 'salp-tabs min-w-0',
  list: 'salp-tab-list group/tab-list flex min-w-0 shrink-0 items-stretch data-[orientation=vertical]:flex-col',
  segmentedList:
    'relative isolate gap-1 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface-muted)] p-1',
  // The list scrolls, which would clip the active tab's raised shadow; a little padding fits it.
  panelList: 'gap-0.5 overflow-x-auto bg-transparent px-0 py-0.5 -my-0.5 [scrollbar-width:thin]',
  panelTrigger:
    'transition-[background-color,color,box-shadow] hover:not-disabled:bg-[var(--salp-tab-hover)] min-h-[27px] rounded-md px-2 py-1 text-2xs font-normal data-[selected]:text-[var(--salp-text-highlighted)] data-[selected]:shadow-[var(--salp-shadow-raised)] data-[selected]:[background-image:linear-gradient(var(--salp-accent),var(--salp-accent))] data-[selected]:[background-size:calc(100%_-_1rem)_2px] data-[selected]:[background-position:center_top] data-[selected]:bg-no-repeat',
  panelNeutralTrigger:
    'data-[selected]:bg-[var(--salp-surface-elevated)] data-[selected]:hover:not-disabled:bg-[var(--salp-tab-selected-hover)]',
  panelSurfaceTrigger:
    'data-[selected]:bg-[var(--salp-surface)] data-[selected]:hover:not-disabled:bg-[var(--salp-surface)] data-[selected]:focus-visible:bg-[var(--salp-surface)]',
  strip:
    'salp-tab-strip group/tab-strip relative flex h-10 shrink-0 items-end gap-1 bg-[var(--salp-tab-strip,var(--salp-surface-muted))] [background-image:linear-gradient(var(--salp-tab-border,var(--salp-border)),var(--salp-tab-border,var(--salp-border)))] [background-size:100%_1px] [background-position:bottom] bg-no-repeat',
  stripActions: 'flex h-full shrink-0 items-center gap-px pt-0.5 pe-1',
  // As high as the room above the tabs, so it takes no press from them.
  scrollbar:
    'group/scrollbar absolute top-0 z-20 h-1.5 transition-opacity duration-[var(--salp-motion-normal)] starting:opacity-0 not-data-[shown]:pointer-events-none not-data-[shown]:opacity-0',
  scrollbarThumb:
    'absolute start-0 top-px h-[3px] rounded-full bg-[var(--salp-border-accented)] group-hover/scrollbar:bg-[var(--salp-text-dimmed)] group-active/scrollbar:bg-[var(--salp-text-dimmed)]',
  stripList:
    'relative h-full flex-1 items-end! gap-px overflow-x-auto overflow-y-hidden bg-transparent px-1.5 pt-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
  trigger: `salp-tab salp-hover-scope group/tab relative inline-flex shrink-0 cursor-pointer select-none items-center justify-center gap-1.5 text-ui leading-5 text-[var(--salp-text-muted)] duration-[var(--salp-motion-fast)] hover:not-disabled:text-[var(--salp-text-highlighted)] data-[disabled]:pointer-events-none data-[disabled]:cursor-default data-[disabled]:opacity-50 ${focus}`,
  segmentedTrigger:
    'transition-[background-color,color,box-shadow] relative z-[1] hover:not-disabled:not-data-[selected]:bg-[var(--salp-tab-hover)] min-h-7 flex-1 rounded-sm px-3 py-1 font-medium data-[selected]:bg-[var(--salp-surface)] data-[selected]:text-[var(--salp-text-highlighted)] data-[selected]:shadow-[var(--salp-shadow-raised)]',
  // Only the label fades its color: everything in the tab would inherit each step of it.
  stripTrigger: `transition-[background-color,box-shadow] isolate h-full min-h-8 min-w-0 max-w-52 justify-start! rounded-t-lg not-data-[selected]:after:pointer-events-none not-data-[selected]:after:absolute not-data-[selected]:after:-end-px not-data-[selected]:after:top-1/2 not-data-[selected]:after:h-3.5 not-data-[selected]:after:w-px not-data-[selected]:after:-translate-y-1/2 not-data-[selected]:after:bg-[var(--salp-divider-color)] not-data-[selected]:after:content-[''] not-data-[selected]:hover:after:opacity-0 border border-b-0 border-transparent ps-2.5 pe-1 py-1.5 text-xs font-normal [-webkit-user-drag:element] hover:not-data-[selected]:bg-[color-mix(in_srgb,var(--salp-text-highlighted)_5%,transparent)] data-[selected]:z-10 data-[selected]:border-[var(--salp-tab-border,var(--salp-border))] data-[selected]:bg-[var(--salp-surface)] data-[selected]:text-[var(--salp-text-highlighted)] data-[selected]:hover:bg-[var(--salp-surface)] data-[selected]:focus-visible:bg-[var(--salp-surface)] data-[selected]:before:pointer-events-none data-[selected]:before:absolute data-[selected]:before:bottom-0 data-[selected]:before:-start-2 data-[selected]:before:size-2 data-[selected]:before:[background-image:radial-gradient(circle_at_top_left,transparent_7px,var(--salp-tab-border,var(--salp-border))_7.5px,var(--salp-tab-border,var(--salp-border))_8px,var(--salp-surface)_8.5px)] data-[selected]:before:content-[''] data-[selected]:after:pointer-events-none data-[selected]:after:absolute data-[selected]:after:bottom-0 data-[selected]:after:-end-2 data-[selected]:after:size-2 data-[selected]:after:[background-image:radial-gradient(circle_at_top_right,transparent_7px,var(--salp-tab-border,var(--salp-border))_7.5px,var(--salp-tab-border,var(--salp-border))_8px,var(--salp-surface)_8.5px)] data-[selected]:after:content-[''] group-data-[focused]/tab-strip:data-[selected]:[background-image:linear-gradient(var(--salp-accent),var(--salp-accent))] group-data-[focused]/tab-strip:data-[selected]:[background-size:calc(100%_-_1.25rem)_2px] group-data-[focused]/tab-strip:data-[selected]:[background-position:center_top] group-data-[focused]/tab-strip:data-[selected]:bg-no-repeat [&_svg]:pointer-events-none [&_svg]:[-webkit-user-drag:none] [&_button]:[-webkit-user-drag:none]`,
  groupHeader:
    'salp-tab-group-header relative z-20 flex h-7 max-w-56 shrink-0 items-center gap-px self-center rounded-md bg-transparent',
  groupToggle:
    'h-7 min-h-7! min-w-0 max-w-48 gap-1.5 rounded-md! px-2! text-2xs! font-normal! text-[var(--salp-text-highlighted)]! hover:bg-[var(--salp-state-selected)]! focus-visible:bg-[var(--salp-state-selected)]! transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none',
  groupColor: 'h-3 w-0.5 shrink-0 rounded-full',
  groupDirty:
    'size-1.5 shrink-0 rounded-full bg-[var(--salp-warning)] motion-safe:animate-[salp-dirty-pulse_var(--salp-motion-slow)_var(--salp-ease)]',
  groupCount: 'ms-0.5 shrink-0 text-3xs font-normal text-[var(--salp-text-dimmed)] tabular-nums',
  small: 'min-h-[27px] gap-1.5 px-2 py-1 text-2xs',
  panel: 'salp-tab-panel min-h-0 min-w-0 outline-none',
  panelPadded: 'py-4 text-ui',
  stripLabel: 'transition-[color] duration-[var(--salp-motion-fast)]',
  label: 'salp-tab-label min-w-0 truncate data-[preview]:italic',
  action:
    'salp-tab-action size-5! min-h-5! gap-0! rounded-sm! p-0! [&>.salp-button-label]:inline-flex [&>.salp-button-label]:size-full [&>.salp-button-label]:items-center [&>.salp-button-label]:justify-center [&>.salp-button-label]:overflow-visible [&>.salp-button-label]:leading-none',
  revealAction: 'salp-hover-actions',
  status:
    'salp-tab-status inline-flex size-5 shrink-0 items-center justify-center group-hover/tab:hidden group-focus-within/tab:hidden',
  dot: 'size-1.5 rounded-full bg-current motion-safe:animate-[salp-dirty-pulse_var(--salp-motion-slow)_var(--salp-ease)]'
} as const

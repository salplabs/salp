/**
 * World-space metrics. Hosts that compute geometry (pin anchors, card sizes)
 * must use the same numbers; rows have fixed heights so a pin is always at the
 * vertical center of its row.
 */
export const GRAPH_METRICS = {
  headerHeight: 32,
  rowHeight: 24,
  bodyPadding: 6,
  frameHeaderHeight: 36,
  framePadding: 6,
  frameSectionHeight: 22,
  frameItemHeight: 30,
  frameItemPinHeight: 20,
  frameFooterHeight: 30,
  pinSize: 10
} as const

export const graphStyles = {
  canvas:
    'salp-graph-canvas group/graph relative h-full min-h-0 min-w-0 flex-1 touch-none overflow-hidden bg-[var(--salp-graph-canvas)] select-none outline-none [font-family:var(--salp-font)] focus-visible:shadow-[inset_0_0_0_2px_color-mix(in_srgb,var(--salp-accent)_45%,transparent)]',
  wires: 'salp-graph-wires pointer-events-none absolute inset-0 size-full overflow-visible',
  world: 'salp-graph-world absolute top-0 left-0 size-0 will-change-transform',
  overlay: 'salp-graph-overlay pointer-events-none absolute inset-0 z-20 [&>*]:pointer-events-auto',
  panel:
    'absolute z-20 flex items-center gap-0.5 rounded-lg border border-[var(--salp-border)] bg-[color-mix(in_srgb,var(--salp-surface)_92%,transparent)] p-1 text-xs text-[var(--salp-text)] shadow-lg backdrop-blur-md',

  node: 'salp-graph-node group/node absolute flex flex-col rounded-lg bg-[var(--salp-graph-node)] text-left text-xs text-[var(--salp-text)] shadow-md ring-1 ring-[color-mix(in_srgb,var(--graph-accent)_28%,var(--salp-border))] outline-none transition-[box-shadow,opacity] duration-[var(--salp-motion-fast)] hover:ring-[color-mix(in_srgb,var(--graph-accent)_55%,var(--salp-border))] focus-visible:ring-2 focus-visible:ring-[var(--graph-accent)] data-[related]:ring-[color-mix(in_srgb,var(--graph-accent)_60%,var(--salp-border))] data-[selected]:z-10 data-[selected]:ring-2 data-[selected]:ring-[var(--salp-accent)] data-[selected]:shadow-[0_0_0_4px_color-mix(in_srgb,var(--salp-accent)_18%,transparent),var(--salp-shadow-overlay)] data-[primary]:ring-[3px] data-[dimmed]:opacity-40 data-[dashed]:bg-[color-mix(in_srgb,var(--salp-graph-node)_82%,transparent)] motion-reduce:transition-none',
  nodeDash:
    'pointer-events-none absolute inset-0 rounded-lg border border-dashed border-[color-mix(in_srgb,var(--graph-accent)_70%,transparent)]',
  header:
    'salp-graph-node-header flex h-8 flex-none cursor-grab select-none items-center gap-1.5 rounded-t-lg border-b border-[color-mix(in_srgb,var(--graph-accent)_22%,transparent)] bg-[linear-gradient(90deg,color-mix(in_srgb,var(--graph-accent)_26%,var(--salp-graph-node)),color-mix(in_srgb,var(--graph-accent)_8%,var(--salp-graph-node)))] ps-2 pe-1 active:cursor-grabbing',
  headerIcon:
    'grid size-5 flex-none place-items-center rounded-sm bg-[color-mix(in_srgb,var(--graph-accent)_30%,transparent)] text-[var(--graph-accent)] [&_.salp-icon]:size-3.5',
  title:
    'flex min-w-0 flex-1 items-baseline gap-1 truncate text-ui leading-5 font-semibold text-[var(--salp-text-highlighted)] group-data-[tier=overview]/graph:text-[length:max(13px,calc(10px/var(--graph-scale,1)))] group-data-[tier=far]/graph:text-[length:max(13px,calc(9px/var(--graph-scale,1)))]',
  prefix:
    'flex-none text-2xs font-normal text-[var(--salp-text-muted)] group-data-[tier=overview]/graph:hidden group-data-[tier=far]/graph:hidden',
  kind: 'flex-none text-2xs font-medium text-[color-mix(in_srgb,var(--graph-accent)_85%,var(--salp-text))] group-data-[tier=far]/graph:hidden',
  actions:
    'flex flex-none items-center opacity-0 transition-opacity duration-[var(--salp-motion-fast)] group-hover/node:opacity-100 group-focus-within/node:opacity-100 group-data-[selected]/node:opacity-100 group-data-[tier=far]/graph:hidden',
  body: 'salp-graph-node-body relative flex min-h-0 flex-1 flex-col py-1.5 group-data-[tier=far]/graph:invisible group-data-[tier=overview]/graph:[&>*]:opacity-60',

  row: 'salp-graph-row relative flex h-6 min-w-0 flex-none items-center gap-2 px-3 text-xs',
  rowLabel: 'min-w-0 truncate text-[var(--salp-text-toned)]',
  rowLabelEnd: 'ms-auto min-w-0 truncate text-end text-[var(--salp-text-toned)]',

  pin: 'salp-graph-pin absolute top-1/2 z-10 grid size-4 -translate-y-1/2 cursor-crosshair select-none place-items-center rounded-full outline-none after:absolute after:-inset-1.5 after:content-[""] focus-visible:bg-[color-mix(in_srgb,var(--graph-pin)_25%,transparent)] data-[side=left]:-start-2 data-[side=right]:-end-2 data-[state=incompatible]:opacity-20',
  pinDot:
    'salp-graph-pin-dot block size-2.5 border-2 border-[var(--graph-pin)] bg-[var(--salp-graph-node)] transition-transform duration-[var(--salp-motion-fast)] group-hover/pin:scale-125 data-[connected]:bg-[var(--graph-pin)] data-[shape=circle]:rounded-full data-[shape=diamond]:size-2 data-[shape=diamond]:rotate-45 data-[shape=diamond]:rounded-[1px] data-[shape=arrow]:h-2.5 data-[shape=arrow]:w-2 data-[shape=arrow]:border-0 data-[shape=arrow]:bg-[var(--graph-pin)] data-[shape=arrow]:opacity-55 data-[shape=arrow]:[clip-path:polygon(0_0,100%_50%,0_100%)] data-[shape=arrow]:data-[connected]:opacity-100 data-[state=compatible]:shadow-[0_0_0_3px_var(--salp-graph-node),0_0_0_5px_var(--graph-pin)] data-[state=compatible]:motion-safe:animate-[salp-pulse_1.2s_ease-in-out_infinite] data-[state=connecting]:shadow-[0_0_0_3px_var(--salp-graph-node),0_0_0_5px_var(--graph-pin)]',

  frame:
    'salp-graph-frame group/frame absolute flex flex-col rounded-xl bg-[color-mix(in_srgb,var(--salp-graph-node)_88%,var(--graph-accent))] shadow-md ring-1 ring-[color-mix(in_srgb,var(--graph-accent)_32%,var(--salp-border))] transition-[box-shadow,opacity] duration-[var(--salp-motion-normal)] data-[selected]:ring-2 data-[selected]:ring-[var(--salp-accent)] data-[highlighted]:ring-2 data-[highlighted]:ring-[var(--graph-accent)] data-[highlighted]:shadow-[0_0_0_6px_color-mix(in_srgb,var(--graph-accent)_22%,transparent),var(--salp-shadow-overlay)] data-[dimmed]:opacity-40 data-[drop]:outline-2 data-[drop]:outline-offset-4 data-[drop]:outline-dashed data-[drop]:outline-[var(--salp-accent)] motion-reduce:transition-none',
  frameHeader:
    'salp-graph-frame-header flex h-9 flex-none cursor-grab select-none items-center gap-2 rounded-t-xl ps-3 pe-1.5 outline-none focus-visible:bg-[var(--salp-state-focus)] active:cursor-grabbing group-data-[collapsed]/frame:rounded-b-xl',
  frameBody:
    'salp-graph-frame-body flex min-h-0 flex-1 flex-col p-1.5 group-data-[tier=far]/graph:invisible',
  frameSection:
    'flex h-[22px] flex-none items-end px-2 pb-0.5 text-2xs font-semibold text-[var(--salp-text-muted)]',
  frameFooter:
    'salp-graph-frame-footer flex h-[30px] flex-none items-center gap-1 overflow-hidden border-t border-[color-mix(in_srgb,var(--graph-accent)_18%,transparent)] px-2 group-data-[tier=far]/graph:invisible',
  frameEmpty:
    'flex h-9 flex-none items-center justify-center rounded-md border border-dashed border-[var(--salp-border)] text-2xs text-[var(--salp-text-muted)]',
  item: 'salp-graph-item group/item relative flex flex-none cursor-pointer select-none flex-col rounded-md text-xs outline-none hover:bg-[var(--salp-state-hover)] focus-visible:bg-[var(--salp-state-focus)] data-[selected]:bg-[var(--salp-state-selected)] data-[selected]:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--salp-accent)_55%,transparent)] data-[dragging]:opacity-40 transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none',
  itemMain: 'flex h-[30px] flex-none items-center gap-2 px-2',
  itemPin:
    'relative flex h-5 flex-none items-center justify-end ps-6 pe-3 text-2xs text-[var(--salp-text-muted)]',

  chip: 'salp-graph-chip salp-hover-scope inline-flex h-5 max-w-full min-w-6 flex-initial select-none items-center gap-0.5 rounded-sm bg-[color-mix(in_srgb,var(--graph-chip)_16%,transparent)] ps-0.5 pe-1 text-2xs leading-4 font-medium text-[var(--salp-text-highlighted)] ring-1 ring-[color-mix(in_srgb,var(--graph-chip)_40%,transparent)] transition-[background-color,box-shadow] duration-[var(--salp-motion-fast)] hover:bg-[color-mix(in_srgb,var(--graph-chip)_26%,transparent)] data-[active]:ring-2 data-[active]:ring-[var(--graph-chip)]',
  chipSign:
    'grid size-4 flex-none place-items-center rounded-xs font-bold text-[var(--graph-op)] outline-none enabled:cursor-pointer enabled:hover:bg-[color-mix(in_srgb,var(--graph-op)_22%,transparent)] focus-visible:bg-[color-mix(in_srgb,var(--graph-op)_22%,transparent)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none',
  chipLabel:
    'min-w-0 cursor-pointer truncate rounded-xs px-0.5 outline-none hover:underline focus-visible:bg-[var(--salp-state-focus)]',
  chipRemove:
    'salp-hover-actions grid size-4 flex-none cursor-pointer place-items-center rounded-xs text-[var(--salp-text-muted)] outline-none hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-danger)] focus-visible:bg-[var(--salp-state-focus)] [&_.salp-icon]:size-3 transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none',
  chipAdd:
    'inline-grid h-5 flex-none cursor-pointer place-items-center rounded-sm px-1 text-[var(--salp-text-muted)] border border-dashed border-[var(--salp-border-accented)] outline-none hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-text-highlighted)] focus-visible:bg-[var(--salp-state-focus)] disabled:cursor-not-allowed disabled:opacity-50 [&_.salp-icon]:size-3 transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none',

  field: 'salp-graph-field flex h-6 min-w-0 flex-1 items-center gap-2 overflow-hidden',
  fieldLabel:
    'w-[4.5rem] flex-none truncate data-[compact]:w-auto data-[compact]:max-w-20 text-2xs text-[var(--salp-text-muted)]',
  fieldControl:
    'h-5 w-0 min-w-0 flex-1 select-text rounded-sm border-0 bg-[var(--salp-surface-muted)] px-1.5 text-xs text-[var(--salp-text-highlighted)] tabular-nums outline-none ring-1 ring-transparent placeholder:text-[var(--salp-text-dimmed)] hover:ring-[var(--salp-border-accented)] focus:bg-[var(--salp-surface)] focus:ring-[var(--salp-input-focus-border)] disabled:cursor-not-allowed disabled:opacity-60',
  fieldButton:
    'flex h-5 min-w-0 flex-1 cursor-pointer select-none items-center justify-between gap-1 rounded-sm bg-[var(--salp-surface-muted)] px-1.5 text-xs text-[var(--salp-text-highlighted)] outline-none ring-1 ring-transparent hover:ring-[var(--salp-border-accented)] focus-visible:ring-[var(--salp-input-focus-border)] disabled:cursor-not-allowed disabled:opacity-60 [&_.salp-icon]:size-3 [&_.salp-icon]:text-[var(--salp-text-muted)]',
  fieldSwitch:
    'relative inline-flex h-3.5 w-6 flex-none cursor-pointer select-none items-center rounded-full bg-[var(--salp-border-accented)] p-0.5 outline-none transition-colors duration-[var(--salp-motion-fast)] after:size-2.5 after:rounded-full after:bg-white after:shadow-sm after:transition-transform after:content-[""] aria-checked:bg-[var(--salp-accent)] aria-checked:after:translate-x-2.5 focus-visible:ring-2 focus-visible:ring-[var(--salp-input-focus-border)] disabled:cursor-not-allowed disabled:opacity-60',

  wire: 'salp-graph-wire fill-none [stroke-linecap:round] [vector-effect:non-scaling-stroke] transition-[opacity,stroke-width] duration-[var(--salp-motion-fast)] motion-reduce:transition-none',
  wireHit:
    'pointer-events-[stroke] cursor-pointer fill-none stroke-transparent outline-none [vector-effect:non-scaling-stroke] hover:stroke-[color-mix(in_srgb,var(--salp-accent)_16%,transparent)] focus-visible:stroke-[color-mix(in_srgb,var(--salp-accent)_32%,transparent)]',
  wireLabel:
    'pointer-events-none fill-[var(--salp-text-muted)] text-3xs font-semibold [paint-order:stroke] [stroke-linejoin:round] stroke-[var(--salp-graph-canvas)] [stroke-width:4px]'
} as const

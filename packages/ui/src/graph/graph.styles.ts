/**
 * World-space metrics. Hosts that compute geometry (pin anchors, card sizes)
 * must use the same numbers; rows have fixed heights so a pin is always at the
 * vertical center of its row.
 */
export const GRAPH_METRICS = {
  headerHeight: 32,
  rowHeight: 24,
  bodyPadding: 6
} as const

export const graphStyles = {
  canvas:
    'salp-graph-canvas group/graph relative h-full min-h-0 min-w-0 flex-1 touch-none overflow-hidden bg-[var(--salp-graph-canvas)] select-none outline-none [font-family:var(--salp-font)] focus-visible:shadow-[inset_0_0_0_2px_color-mix(in_srgb,var(--salp-accent)_45%,transparent)]',
  wires: 'salp-graph-wires pointer-events-none absolute inset-0 size-full overflow-visible',
  world: 'salp-graph-world absolute top-0 left-0 size-0 will-change-transform',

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

  wire: 'salp-graph-wire fill-none [stroke-linecap:round] [vector-effect:non-scaling-stroke] transition-[opacity,stroke-width] duration-[var(--salp-motion-fast)] motion-reduce:transition-none',
  wireHit:
    'pointer-events-[stroke] cursor-pointer fill-none stroke-transparent outline-none [vector-effect:non-scaling-stroke] hover:stroke-[color-mix(in_srgb,var(--salp-accent)_16%,transparent)] focus-visible:stroke-[color-mix(in_srgb,var(--salp-accent)_32%,transparent)]',
  wireLabel:
    'pointer-events-none fill-[var(--salp-text-muted)] text-3xs font-semibold [paint-order:stroke] [stroke-linejoin:round] stroke-[var(--salp-graph-canvas)] [stroke-width:4px]'
} as const

const focus =
  'outline-none focus-visible:bg-[var(--salp-surface-elevated)] focus-visible:shadow-[var(--salp-shadow-raised)]'

export const collapsibleStyles = {
  root: 'salp-collapsible min-w-0',
  card: 'salp-collapsible-card [--salp-collapsible-radius:0.75rem] overflow-hidden rounded-[var(--salp-collapsible-radius)] border border-[var(--salp-border)] bg-[var(--salp-surface)]',
  header: 'salp-collapsible-header flex min-w-0 items-stretch',
  plainHeader: 'gap-3',
  cardHeader: '[--salp-collapsible-inset:0.375rem] gap-1.5 p-[var(--salp-collapsible-inset)]',
  compactHeader: '[--salp-collapsible-inset:0.25rem] gap-1 p-[var(--salp-collapsible-inset)]',
  trigger: `salp-collapsible-trigger group/disclosure flex min-w-0 flex-1 cursor-pointer select-none items-center gap-2 text-start text-sm text-[var(--salp-text-highlighted)] transition-[background-color,box-shadow] duration-[var(--salp-motion-fast)] disabled:cursor-default motion-reduce:transition-none ${focus}`,
  plainTrigger: 'rounded-md py-2 enabled:hover:bg-[var(--salp-state-hover)]',
  cardTrigger:
    'self-stretch gap-3 rounded-[max(0px,calc(var(--salp-collapsible-radius)_-_var(--salp-collapsible-inset)))] enabled:hover:bg-[var(--salp-surface-elevated)] enabled:hover:shadow-[var(--salp-shadow-raised)]',
  cardTriggerPadding: 'min-h-9 px-2 py-2',
  compactTriggerPadding: 'min-h-8 px-2 py-1.5',
  icon: 'shrink-0 text-[var(--salp-text-muted)]',
  heading: 'min-w-0 flex-1',
  label: 'block font-medium',
  description: 'mt-0.5 block text-xs font-normal leading-5 text-[var(--salp-text-muted)]',
  indicator:
    'salp-collapsible-indicator inline-flex shrink-0 text-[var(--salp-text-muted)] transition-transform duration-[var(--salp-motion-normal)] ease-[var(--salp-ease)] motion-reduce:transition-none',
  plainIndicator: 'group-data-[expanded]/disclosure:rotate-90',
  cardIndicator: 'order-2 ms-auto group-data-[expanded]/disclosure:rotate-180',
  actions: 'salp-collapsible-actions ms-auto flex shrink-0 items-center gap-1.5',
  content:
    'salp-collapsible-content grid min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[1fr] transition-[grid-template-rows,display] transition-discrete duration-[var(--salp-motion-normal)] ease-[var(--salp-ease)] motion-reduce:transition-none [&[hidden]]:grid-rows-[0fr] data-grows:starting:grid-rows-[0fr]',
  body: 'salp-collapsible-body flow-root text-ui',
  plainBody: 'pb-3 ps-6 text-[var(--salp-text-muted)]',
  cardBody: 'border-t border-[var(--salp-divider-color)] text-[var(--salp-text)]',
  padding: { none: 'p-0', sm: 'p-3', md: 'p-4' }
} as const

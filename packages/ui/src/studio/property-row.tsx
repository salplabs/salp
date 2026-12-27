import type { JSX } from '@solidjs/web'

export type PropertyRowProps = {
  label: string
  /** Associates the label with a single control; omit for grouped controls. */
  for?: string
  children: JSX.Element
  class?: string
}

/** Dense label-left inspector row shared by viewport studios. */
export function PropertyRow(props: PropertyRowProps) {
  return (
    <div
      data-slot="property-row"
      class={`grid min-w-0 grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-x-1.5 ${props.class ?? ''}`}
    >
      <label for={props.for} class="truncate text-2xs text-[var(--salp-text-muted)]">
        {props.label}
      </label>
      <div class="flex min-w-0 items-center gap-1.5">{props.children}</div>
    </div>
  )
}

import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { TreeRow } from './tree'
import { Icon } from './primitives'

export type SidebarMediaRowProps = {
  title: string
  subtitle?: string
  image?: string
  icon?: string
  selected?: boolean
  focused?: boolean
  active?: boolean
  muted?: boolean
  actions?: JSX.Element
  trailing?: JSX.Element
  badges?: JSX.Element
}
/** Compact two-line tree row shared by worlds, extensions, and other media collections. */
export function SidebarMediaRow(props: SidebarMediaRowProps) {
  return (
    <TreeRow
      flat
      label={props.title}
      selected={props.selected}
      focused={props.focused}
      active={props.active}
      dimmed={props.muted}
      class="h-full gap-2 px-1.5"
      leading={
        <span class="grid size-7 flex-none place-items-center overflow-hidden rounded-md bg-[var(--salp-surface-elevated)] text-[var(--salp-text-muted)]">
          <Show when={props.image} fallback={<Icon name={props.icon ?? 'file'} size={16} />}>
            <img src={props.image} alt="" class="size-full object-cover" />
          </Show>
        </span>
      }
      actions={props.actions}
      decorations={
        <>
          {props.badges}
          {props.trailing}
        </>
      }
    >
      <span class="flex min-w-0 flex-col leading-[18px]">
        <span class="truncate">{props.title}</span>
        <Show when={props.subtitle}>
          <span class="truncate text-2xs text-[var(--salp-text-muted)]">{props.subtitle}</span>
        </Show>
      </span>
    </TreeRow>
  )
}

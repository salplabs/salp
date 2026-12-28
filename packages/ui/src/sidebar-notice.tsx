import { children as resolveChildren } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './primitives'
import { classes } from './classes'

export type SidebarNoticeProps = {
  children: JSX.Element
  actions?: JSX.Element
  tone?: 'neutral' | 'danger' | 'warning'
  icon?: string
  role?: 'status' | 'alert'
}

/** Compact sidebar feedback keeps the message readable and reserves color for its status cue. */
export function SidebarNotice(props: SidebarNoticeProps) {
  const content = resolveChildren(() => props.children)
  const actions = resolveChildren(() => props.actions)
  return (
    <div
      role={props.role ?? (props.tone === 'danger' ? 'alert' : 'status')}
      class="flex shrink-0 items-start gap-2 px-3 py-2 text-xs leading-relaxed text-[var(--salp-text-muted)]"
    >
      <Icon
        name={
          props.icon ??
          (props.tone === 'danger' || props.tone === 'warning' ? 'circle-alert' : 'info')
        }
        size={14}
        class={classes('mt-0.5 shrink-0', {
          'text-[var(--salp-danger)]': props.tone === 'danger',
          'text-[var(--salp-warning)]': props.tone === 'warning'
        })}
      />
      <div class="min-w-0 flex-1">
        <div class="break-words">{content()}</div>
        {actions()}
      </div>
    </div>
  )
}

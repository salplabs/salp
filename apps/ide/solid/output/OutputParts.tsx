import { createMemo, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Divider, Icon } from '@salplabs/ui'
import { useOutput } from './OutputContext'

export function OutputSubbar(props: { children: JSX.Element }) {
  return (
    <>
      <div class="flex min-h-9 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1 text-xs text-[var(--salp-text-muted)]">
        {props.children}
      </div>
      <Divider decorative spacing="none" />
    </>
  )
}
export function OutputFileIcon(props: { path: string; fallback?: string }) {
  const { host } = useOutput()
  const icon = createMemo(() => (props.path ? host.resolveFileIcon(props.path) : null))
  return (
    <Icon
      name={icon()?.icon ?? props.fallback ?? 'file'}
      style={{ color: icon()?.color ?? undefined }}
      size={14}
    />
  )
}
export function LocationLabel(props: { line?: number | null; column?: number | null }) {
  return (
    <Show when={props.line != null}>
      <span class="font-normal text-[var(--salp-text-dimmed)]">
        {`Ln ${props.line}`}
        <Show when={props.column != null}>{`, Col ${props.column}`}</Show>
      </span>
    </Show>
  )
}
export const outputColumn = 'flex h-full min-h-0 flex-1 flex-col overflow-hidden'

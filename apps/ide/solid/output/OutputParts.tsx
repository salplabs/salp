import { createEffect, createMemo, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Divider, Icon } from '@salpland/ui'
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
  const { state, current } = useOutput()
  const request = createMemo(() => ({ path: props.path, revision: state().revision }))
  createEffect(request, value => {
    if (value.path) current()?.requestIcon(value.revision, value.path)
  })
  return (
    <Icon
      name={state().fileIcons[props.path]?.icon ?? props.fallback ?? 'file'}
      style={{ color: state().fileIcons[props.path]?.color }}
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

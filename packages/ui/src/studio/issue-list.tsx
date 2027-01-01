import { For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Button } from '../button'
import { Icon } from '../icon'
import { classes } from '../classes'

type IssueSeverity = 'error' | 'warning' | 'info'
type IssueListItem = {
  id: string
  severity: IssueSeverity
  message: JSX.Element
  /** Secondary line such as a code, component or location. */
  detail?: JSX.Element
  /** Where the problem is, shown above the message. */
  location?: JSX.Element
  /** Primary fix or navigation for this issue. */
  actionLabel?: string
  actionIcon?: string
  onAction?: () => void
  actionDisabled?: boolean
  /** Activating the row itself, for example selecting the affected item. */
  onSelect?: () => void
  selected?: boolean
}
type IssueListProps = {
  items: readonly IssueListItem[]
  ariaLabel: string
  /** Shown when there are no items; omit to render nothing. */
  emptyTitle?: string
  emptyDescription?: string
  class?: string
}

const ICON: Record<IssueSeverity, string> = {
  error: 'circle-x',
  warning: 'triangle-alert',
  info: 'info'
}
const TONE: Record<IssueSeverity, string> = {
  error: 'text-[var(--salp-danger)]',
  warning: 'text-[var(--salp-warning)]',
  info: 'text-[var(--salp-info)]'
}
const FRAME: Record<IssueSeverity, string> = {
  error: 'border-[var(--salp-danger)]/30 bg-[var(--salp-danger)]/6',
  warning: 'border-[var(--salp-warning)]/25 bg-[var(--salp-warning)]/5',
  info: 'border-[var(--salp-border)] bg-[var(--salp-surface-muted)]/40'
}

/** Problems with severity, location and an optional fix; shared by studio diagnostics panels. */
export function IssueList(props: IssueListProps) {
  return (
    <Show
      when={props.items.length}
      fallback={
        <Show when={props.emptyTitle}>
          <div
            class={`flex flex-col items-center justify-center rounded-lg border border-dashed border-[var(--salp-border)] px-4 py-8 text-center ${props.class ?? ''}`}
          >
            <Icon name="shield-check" class="mb-2 size-6 text-[var(--salp-success)]" />
            <p class="text-sm font-medium text-[var(--salp-text)]">{props.emptyTitle}</p>
            <Show when={props.emptyDescription}>
              <p class="mt-1 text-xs text-[var(--salp-text-muted)]">{props.emptyDescription}</p>
            </Show>
          </div>
        </Show>
      }
    >
      <ul aria-label={props.ariaLabel} class={`space-y-1.5 ${props.class ?? ''}`}>
        <For each={props.items} keyed={item => item.id}>
          {item => (
            <li
              class={classes(
                'relative flex items-start gap-2 rounded-lg border p-2 text-xs transition-colors',
                FRAME[item().severity],
                item().selected && 'ring-1 ring-[var(--salp-accent)]/50',
                item().onSelect &&
                  'hover:bg-[var(--salp-state-hover)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none'
              )}
            >
              <Icon
                name={ICON[item().severity]}
                size="sm"
                class={classes('mt-px shrink-0', TONE[item().severity])}
                aria-label={item().severity}
              />
              <div class="min-w-0 flex-1">
                <Show when={item().location}>
                  <p class="mb-0.5 truncate text-3xs font-medium text-[var(--salp-text-muted)]">
                    {item().location}
                  </p>
                </Show>
                <Show
                  when={item().onSelect}
                  fallback={<p class="leading-4 text-[var(--salp-text)]">{item().message}</p>}
                >
                  <button
                    type="button"
                    class="text-start leading-4 text-[var(--salp-text)] outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-[var(--salp-accent)]/40"
                    onClick={() => item().onSelect?.()}
                  >
                    {item().message}
                  </button>
                </Show>
                <Show when={item().detail}>
                  <p class="mt-0.5 break-words font-mono text-3xs leading-4 text-[var(--salp-text-muted)]">
                    {item().detail}
                  </p>
                </Show>
              </div>
              <Show when={item().onAction}>
                <Button
                  size="xs"
                  variant="ghost"
                  class="relative z-10 shrink-0"
                  icon={item().actionIcon}
                  trailingIcon={item().actionIcon ? undefined : 'arrow-right'}
                  label={item().actionLabel ?? 'Show'}
                  disabled={item().actionDisabled}
                  onClick={() => item().onAction?.()}
                />
              </Show>
            </li>
          )}
        </For>
      </ul>
    </Show>
  )
}

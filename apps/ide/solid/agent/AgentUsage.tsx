import { For, Show } from 'solid-js'
import { Button, Popover, Progress } from '@salplabs/ui'
import type { AgentLimitWindow } from '@salplabs/agent-host/protocol'
import { providerLabel } from '../../app/workbench/agent/models'
import { formatDeadline } from '../../app/workbench/agent/threadStatus'
import { useAgent } from './AgentContext'
import type { AgentThreadView } from '../runtime/agent/agentView'

/** From here on a limit is worth a warning. */
const NEARLY = 80
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
const tone = (percent: number) =>
  percent >= 95 ? ('danger' as const) : percent >= NEARLY ? ('warning' as const) : undefined

function Meter(props: { label: string; percent: number; detail: string }) {
  return (
    <div class="flex flex-col gap-1.5">
      <div class="flex items-baseline gap-2 text-xs">
        <span class="font-medium">{props.label}</span>
        <span class="ms-auto tabular-nums">{`${Math.round(props.percent)}%`}</span>
      </div>
      <Progress
        value={props.percent}
        size="xs"
        tone={tone(props.percent) ?? 'primary'}
        label={props.label}
      />
      <span class="text-2xs text-[var(--salp-text-muted)]">{props.detail}</span>
    </div>
  )
}

/** How full the thread's context is and what is left of the plan. */
export function AgentUsage(props: {
  thread: AgentThreadView
  open: boolean
  onOpenChange(open: boolean): void
}) {
  const ui = useAgent()
  const provider = () => props.thread.settings.provider
  const limits = () => ui.agent.providers.limits.value[provider()]
  /** Share of the context window in use; null until the provider has said. */
  const filled = () => {
    const use = props.thread.context
    return use?.window ? Math.min(100, (use.tokens / use.window) * 100) : null
  }
  const tightest = () =>
    limits()?.windows.reduce<AgentLimitWindow | null>(
      (worst, entry) => (!worst || entry.usedPercent > worst.usedPercent ? entry : worst),
      null
    ) ?? null
  const warning = () => {
    const limit = tightest()
    return limit && limit.usedPercent >= NEARLY ? limit : null
  }
  const summary = () =>
    [
      filled() !== null && `context ${Math.round(filled()!)}% full`,
      warning() && `${warning()!.label} limit ${Math.round(warning()!.usedPercent)}% used`
    ]
      .filter(Boolean)
      .join(', ')
  return (
    <Popover
      open={props.open}
      onOpenChange={open => {
        if (open) ui.run(ui.agent.providers.refreshLimits)
        props.onOpenChange(open)
      }}
      placement="top-end"
      ariaLabel="Usage"
      class="w-72"
      renderTrigger={attributes => (
        <Button
          {...attributes}
          size="xs"
          variant="ghost"
          class="tabular-nums"
          aria-label={summary() ? `Usage: ${summary()}` : 'Usage'}
          leading={
            <svg viewBox="0 0 16 16" class="size-3.5 -rotate-90" aria-hidden="true">
              <circle
                cx="8"
                cy="8"
                r="6"
                fill="none"
                stroke="var(--salp-border-accented)"
                stroke-width="2.5"
              />
              <circle
                cx="8"
                cy="8"
                r="6"
                fill="none"
                stroke={
                  tone(filled() ?? 0) ? `var(--salp-${tone(filled()!)!})` : 'var(--salp-accent)'
                }
                stroke-width="2.5"
                pathLength="100"
                stroke-dasharray={`${filled() ?? 0} 100`}
              />
            </svg>
          }
        >
          {warning() && (
            <span
              class={
                tone(warning()!.usedPercent) === 'danger'
                  ? 'text-[var(--salp-danger)]'
                  : 'text-[var(--salp-warning)]'
              }
            >
              {`${warning()!.label} ${Math.round(warning()!.usedPercent)}%`}
            </span>
          )}
        </Button>
      )}
    >
      <div class="flex flex-col gap-4">
        <Show
          when={props.thread.context}
          fallback={
            <p class="text-xs text-[var(--salp-text-muted)]">
              Context use shows after the first reply.
            </p>
          }
        >
          {use => (
            <Meter
              label="Context"
              percent={filled() ?? 0}
              detail={
                use().window
                  ? `${compact.format(use().tokens)} of ${compact.format(use().window!)} tokens`
                  : `${compact.format(use().tokens)} tokens`
              }
            />
          )}
        </Show>
        <div class="flex flex-col gap-3 border-t border-[var(--salp-divider-color)] pt-3">
          <h3 class="text-xs text-[var(--salp-text-muted)]">
            {`${providerLabel(provider())} plan limits`}
          </h3>
          <For
            each={limits()?.windows ?? []}
            keyed={entry => entry.id}
            fallback={
              <p class="text-xs text-[var(--salp-text-muted)]">
                {limits() ? 'This account has no plan limits.' : 'Not known yet.'}
              </p>
            }
          >
            {entry => (
              <Meter
                label={entry().label}
                percent={entry().usedPercent}
                detail={
                  entry().resetsAt
                    ? `Resets ${formatDeadline(entry().resetsAt!)}`
                    : 'Resets with use'
                }
              />
            )}
          </For>
        </div>
      </div>
    </Popover>
  )
}

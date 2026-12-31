import { createSignal, onSettled } from 'solid-js'
import { Icon, classes, whileShown } from '@salplabs/ui'
import { activityLine, formatElapsed } from '../../app/workbench/agent/outcomes'
import type { AgentThreadView } from '../runtime/agent/agentView'

/** What a running thread does, or waits for. */
export function threadActivity(thread: AgentThreadView | undefined): string {
  if (!thread?.run) return ''
  if (thread.run.question) return 'Waiting for your answer'
  if (thread.run.approval) return 'Waiting for your approval'
  const reply = thread.messages.at(-1)
  return (reply?.role === 'assistant' && activityLine(reply.parts)) || 'Thinking'
}

export function Elapsed(props: { since: number }) {
  const [now, setNow] = createSignal(Date.now())
  onSettled(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  })
  const elapsed = whileShown(() => formatElapsed(now() - props.since))
  return <span class="shrink-0 tabular-nums">{elapsed()}</span>
}

/** The live line under a running reply. Screen readers hear thread status changes, not each step. */
export function AgentActivity(props: { thread: AgentThreadView }) {
  const waiting = () => !!(props.thread.run?.question || props.thread.run?.approval)
  const activity = whileShown(() => threadActivity(props.thread))
  return (
    <div
      data-agent-activity
      class="flex min-h-7 min-w-0 items-center gap-1.5 text-xs text-[var(--salp-text-muted)]"
    >
      <Icon
        name={waiting() ? 'hand' : 'loader-circle'}
        size={13}
        class={classes(
          'shrink-0 text-[var(--salp-accent)]',
          !waiting() && 'motion-safe:animate-spin'
        )}
      />
      <span class="min-w-0 truncate">{activity()}</span>
      {props.thread.run && (
        <>
          <span aria-hidden="true">·</span>
          <Elapsed since={props.thread.run.startedAt} />
        </>
      )}
    </div>
  )
}

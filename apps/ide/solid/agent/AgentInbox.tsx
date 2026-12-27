import { createMemo, createSignal, Show } from 'solid-js'
import { Button, ToolbarButton } from '@salpland/ui'
import { useAgentUi } from './AgentContext'
import { AgentRequests } from './AgentRequests'

/** Every question and approval of all threads, one at a time and answered in place. */
export function AgentInbox(props: { /** Comes first. */ threadId: string | null }) {
  const ui = useAgentUi()
  const [chosen, setChosen] = createSignal<string | null>(null)
  const waiting = createMemo(() => {
    const threads = ui.state.threads.filter(thread => thread.run?.approval || thread.run?.question)
    const first = threads.filter(thread => thread.id === props.threadId)
    return [...first, ...threads.filter(thread => thread.id !== props.threadId)]
  })
  const index = () =>
    Math.max(
      0,
      waiting().findIndex(thread => thread.id === chosen())
    )
  const current = () => waiting()[index()]
  const step = (by: number) => {
    const count = waiting().length
    setChosen(waiting()[(index() + by + count) % count]?.id ?? null)
  }
  return (
    <Show when={current()}>
      {thread => (
        <section aria-label="Questions" class="space-y-2">
          <Show when={waiting().length > 1 || thread().id !== props.threadId}>
            <div class="flex items-center gap-2 text-xs">
              <Button
                size="xs"
                variant="link"
                class="min-w-0"
                onClick={() => ui.run({ type: 'panel', thread: thread().id })}
              >
                <span class="truncate">{thread().title}</span>
              </Button>
              <span class="flex-1" />
              <Show when={waiting().length > 1}>
                <span class="text-[var(--salp-text-muted)] tabular-nums" role="status">
                  {`${index() + 1} of ${waiting().length}`}
                </span>
                <ToolbarButton
                  icon="chevron-left"
                  label="Previous question"
                  tooltip="Previous"
                  size="xs"
                  onClick={() => step(-1)}
                />
                <ToolbarButton
                  icon="chevron-right"
                  label="Next question"
                  tooltip="Next"
                  size="xs"
                  onClick={() => step(1)}
                />
              </Show>
            </div>
          </Show>
          <AgentRequests threadId={thread().id} />
        </section>
      )}
    </Show>
  )
}

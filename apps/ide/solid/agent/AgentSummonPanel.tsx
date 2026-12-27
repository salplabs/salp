import { Show } from 'solid-js'
import { AgentPanel, Button, Kbd, ToolbarButton } from '@salpland/ui'
import { AgentChangeTray } from './AgentChangeTray'
import { AgentComposer } from './AgentComposer'
import { AgentConnection } from './AgentConnection'
import { AgentDeskThreads } from './AgentDeskThreads'
import { AgentInbox } from './AgentInbox'
import { AgentTranscriptTurns } from './AgentTranscript'
import { AgentQueue } from './AgentQueue'
import { AgentTakes } from './AgentTakes'
import { useAgentUi } from './AgentContext'

/** The Desk: one conversation about all threads, their questions and results. It can also show one thread. */
export function AgentSummonPanel(props: {
  /** The Desk's id, a thread's, or null until there is a Desk. */
  threadId: string | null
  /** Open a tab: this thread's, or a new one to connect a provider in. */
  onThread(): void
  onMinimize(): void
  focusRef(focus: (() => void) | undefined): void
}) {
  const ui = useAgentUi()
  const thread = () => ui.state.threads.find(entry => entry.id === props.threadId)
  const single = () => (thread() && !thread()!.desk ? thread()! : null)
  const provider = () => thread()?.settings.provider ?? ui.state.defaults.provider
  return (
    <AgentPanel
      data-agent-dialog
      fitLastTurn
      resizable
      composer={<AgentComposer threadId={props.threadId} variant="bar" focusRef={props.focusRef} />}
      footer={
        <>
          <Show
            when={single()}
            fallback={
              <Show when={thread()?.messages.length && !thread()?.run}>
                <Button size="xs" variant="link" onClick={() => ui.run({ type: 'clearDesk' })}>
                  Start over
                </Button>
              </Show>
            }
          >
            {current => (
              <>
                <Button
                  size="xs"
                  variant="link"
                  icon="arrow-left"
                  onClick={() => ui.run({ type: 'panel', thread: null })}
                >
                  All threads
                </Button>
                <Button size="xs" variant="link" onClick={props.onThread}>
                  Open thread
                </Button>
                <span class="hidden min-w-0 flex-1 truncate sm:block">{current().title}</span>
              </>
            )}
          </Show>
          <Show when={!single()}>
            <span class="hidden min-w-0 flex-1 truncate sm:block">
              Your files change when you keep the result
            </span>
          </Show>
          <span class="ms-auto inline-flex items-center gap-1">
            <Kbd keys={['mod', 'I']} size="xs" /> to toggle
          </span>
          <ToolbarButton
            icon="chevron-down"
            label="Minimize agent"
            shortcuts={['esc']}
            size="xs"
            onClick={props.onMinimize}
          />
        </>
      }
    >
      <Show when={thread()?.messages.length ? thread() : null}>
        {/* The whole thread scrolls here; the panel opens sized to the latest turn. */}
        {current => <AgentTranscriptTurns thread={current()} class="space-y-5" />}
      </Show>
      <AgentInbox threadId={props.threadId} />
      <Show when={single()} fallback={<AgentDeskThreads />}>
        {current => (
          <>
            <AgentTakes jobId={current().id} />
            <AgentChangeTray threadId={current().id} compact />
          </>
        )}
      </Show>
      <Show when={props.threadId}>{id => <AgentQueue threadId={id()} />}</Show>
      <AgentConnection provider={provider()} compact onSetUp={props.onThread} />
    </AgentPanel>
  )
}

import { createMemo, For, Show } from 'solid-js'
import { AgentQueuedMessage, Button, Icon, ToolbarButton, TooltipArea } from '@salpland/ui'
import { useAgentUi } from './AgentContext'
import { referenceLabel } from './referenceLabel'
import { referencedThread } from '../../app/workbench/agent/references'

export function AgentQueue(props: { threadId: string }) {
  const ui = useAgentUi()
  const thread = createMemo(() => ui.state.threads.find(thread => thread.id === props.threadId))
  const queue = () => thread()?.queue ?? []
  return (
    <Show when={queue().length}>
      <div aria-label="Queued messages" class="flex min-w-0 flex-col gap-1">
        <For each={queue()} keyed={entry => entry.id}>
          {(entry, index) => (
            <AgentQueuedMessage
              text={entry().text}
              actions={
                <>
                  <Show when={thread()?.canSteer || thread()?.steering}>
                    <Button
                      size="xs"
                      variant="soft"
                      icon="arrow-up"
                      loading={thread()?.steering}
                      disabled={!thread()?.canSteer || thread()?.steering}
                      onClick={() =>
                        ui.run({ type: 'sendQueuedNow', thread: props.threadId, id: entry().id })
                      }
                    >
                      Send now
                    </Button>
                  </Show>
                  <ToolbarButton
                    icon="pencil"
                    label="Edit queued message"
                    tooltip="Edit message"
                    size="xs"
                    disabled={thread()?.steering}
                    onClick={() =>
                      ui.run({
                        type: 'unqueue',
                        thread: props.threadId,
                        index: index(),
                        text: entry().text,
                        edit: true
                      })
                    }
                  />
                  <ToolbarButton
                    icon="x"
                    label="Remove queued message"
                    size="xs"
                    disabled={thread()?.steering}
                    onClick={() =>
                      ui.run({
                        type: 'unqueue',
                        thread: props.threadId,
                        index: index(),
                        text: entry().text
                      })
                    }
                  />
                </>
              }
            >
              <div aria-label="Queued context" class="flex min-w-0 flex-wrap gap-1">
                <For
                  each={[
                    ...new Set(
                      [entry().context.activePath, ...entry().context.files].filter(
                        (path): path is string => !!path
                      )
                    )
                  ]}
                >
                  {path => (
                    <TooltipArea
                      content={referenceLabel(ui.state.threads, path).full}
                      class="min-w-0 max-w-full"
                    >
                      <span class="inline-flex max-w-full items-center gap-1 rounded bg-[var(--salp-surface-muted)] px-1.5 py-0.5 text-3xs">
                        <Icon
                          name={referencedThread(path) ? 'message-square' : 'file'}
                          size={11}
                          class="shrink-0"
                        />
                        <span class="truncate">{referenceLabel(ui.state.threads, path).short}</span>
                      </span>
                    </TooltipArea>
                  )}
                </For>
                <Show when={entry().context.selection}>
                  {selection => (
                    <TooltipArea
                      content={selection().path ? `Selection · ${selection().path}` : 'Selection'}
                      class="min-w-0 max-w-full"
                    >
                      <span class="block truncate rounded bg-[var(--salp-surface-muted)] px-1.5 py-0.5 text-3xs">
                        Selection · {selection().path?.split('/').pop() ?? 'Current selection'}
                      </span>
                    </TooltipArea>
                  )}
                </Show>
              </div>
            </AgentQueuedMessage>
          )}
        </For>
      </div>
    </Show>
  )
}

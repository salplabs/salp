import { For, Show } from 'solid-js'
import { AgentQueuedMessage, Button, Icon, ToolbarButton, TooltipArea } from '@salplabs/ui'
import { useAgent } from './AgentContext'
import { referenceLabel } from './referenceLabel'
import { referencedThread } from '../../app/workbench/agent/references'

export function AgentQueue(props: { threadId: string }) {
  const ui = useAgent()
  const thread = () => ui.thread(props.threadId)
  const steering = () => !!thread()?.run?.steeringId
  const canSteer = () => !!thread()?.run?.canSteer
  const queue = () => thread()?.queue ?? []
  return (
    <Show when={queue().length}>
      <div aria-label="Queued messages" class="flex min-w-0 flex-col gap-1">
        <For each={queue()} keyed={entry => entry.id}>
          {entry => (
            <AgentQueuedMessage
              text={entry().text}
              actions={
                <>
                  <Show when={canSteer() || steering()}>
                    <Button
                      size="xs"
                      variant="soft"
                      icon="arrow-up"
                      loading={steering()}
                      disabled={!canSteer() || steering()}
                      onClick={() => ui.run(() => ui.agent.runs.steer(props.threadId, entry().id))}
                    >
                      Send now
                    </Button>
                  </Show>
                  <ToolbarButton
                    icon="pencil"
                    label="Edit queued message"
                    tooltip="Edit message"
                    size="xs"
                    disabled={steering()}
                    onClick={() => ui.unqueue(props.threadId, entry().id, true)}
                  />
                  <ToolbarButton
                    icon="x"
                    label="Remove queued message"
                    size="xs"
                    disabled={steering()}
                    onClick={() => ui.unqueue(props.threadId, entry().id)}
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
                      content={referenceLabel(ui.titleOf, path).full}
                      class="min-w-0 max-w-full"
                    >
                      <span class="inline-flex max-w-full items-center gap-1 rounded bg-[var(--salp-surface-muted)] px-1.5 py-0.5 text-3xs">
                        <Icon
                          name={referencedThread(path) ? 'message-square' : 'file'}
                          size={11}
                          class="shrink-0"
                        />
                        <span class="truncate">{referenceLabel(ui.titleOf, path).short}</span>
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

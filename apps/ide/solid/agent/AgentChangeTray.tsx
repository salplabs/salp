import { AgentFileIcon } from './AgentFileIcon'
import { LineCounts } from './AgentTurnFiles'
import { createMemo, createSignal, For, Show } from 'solid-js'
import {
  Badge,
  Button,
  CollapsibleCard,
  Icon,
  LoadingState,
  ToolbarButton,
  TooltipArea,
  classes
} from '@salpland/ui'
import { browserStorage, readStored, writeStored } from '../../app/utils/persistentStorage'
import { useAgentUi } from './AgentContext'

export function AgentChangeTray(props: { threadId: string; compact?: boolean }) {
  const ui = useAgentUi()
  const key = () => `salp-ide-agent-tray-collapsed:${props.compact ? 'bar' : 'tab'}`
  const storage = browserStorage()
  const [collapsed, setCollapsed] = createSignal(readStored(storage, key()) !== '0')
  const thread = createMemo(() => ui.state.threads.find(entry => entry.id === props.threadId))
  const review = () => thread()?.review
  const running = () => !!thread()?.run
  const total = (side: 'added' | 'removed') => files().reduce((sum, file) => sum + file[side], 0)
  const files = () => review()?.groups.flatMap(group => group.files) ?? []
  const conflicted = () => files().some(file => file.error)
  const locked = () => !!thread()?.reviewing || ui.state.reviewLoading
  // Deciding the whole changeset leaves at once. The controller stays canonical: once its
  // decision settles, a review that is still pending (a failed write) shows again.
  const [leaving, setLeaving] = createSignal<string | null>(null)
  const decide = async (
    decision: 'keep' | 'reject' | 'recheck',
    paths?: string[],
    prefer?: 'draft' | 'project'
  ) => {
    const id = review()?.id
    if (!id) return
    // A take stays, so another can still be picked.
    if (decision !== 'recheck' && !paths && !(decision === 'keep' && thread()?.take)) setLeaving(id)
    try {
      await ui.commands.dispatch(ui.state.owner, {
        type: 'review',
        changeset: id,
        decision,
        paths,
        prefer
      })
    } finally {
      if (leaving() === id) setLeaving(null)
    }
  }
  const expand = (expanded: boolean) => {
    setCollapsed(!expanded)
    writeStored(storage, key(), expanded ? '0' : '1')
  }
  return (
    <>
      <Show when={ui.state.reviewLoading}>
        <LoadingState variant="inline" label="Restoring changes to review…" />
      </Show>
      <Show when={ui.state.reviewError}>
        <div
          role="alert"
          class="flex items-center justify-between gap-2 text-xs text-[var(--salp-warning)]"
        >
          <span>{ui.state.reviewError}</span>
          <Button variant="link" size="xs" onClick={() => ui.run({ type: 'retryStorage' })}>
            Retry review storage
          </Button>
        </div>
      </Show>
      <Show when={thread()?.kept && !review() && !running()}>
        <div class="flex items-center gap-2 rounded-xl border border-[var(--salp-border)] px-3 py-2 text-xs">
          <Icon name="check" size={14} class="shrink-0 text-[var(--salp-success)]" />
          <span class="flex-1">
            {thread()?.over
              ? `The changes are in “${thread()!.over!.title}”.`
              : 'The changes are in your project.'}
          </span>
          <Show
            when={thread()?.over}
            fallback={
              <Button
                size="xs"
                variant="outline"
                icon="git-commit-horizontal"
                onClick={() => ui.run({ type: 'openSourceControl' })}
              >
                Commit…
              </Button>
            }
          >
            {over => (
              <Button
                size="xs"
                variant="outline"
                icon="layers"
                onClick={() => ui.run({ type: 'openThread', thread: over().id })}
              >
                Open
              </Button>
            )}
          </Show>
        </div>
      </Show>
      <Show when={review() && files().length && review()!.id !== leaving()}>
        {_current => (
          <CollapsibleCard
            ariaLabel="Agent changes"
            title={
              <span class="inline-flex min-w-0 items-center gap-2">
                <span class="truncate">{review()!.title}</span>
                <Badge label={files().length} size="xs" />
                <LineCounts added={total('added')} removed={total('removed')} />
              </span>
            }
            icon="sparkles"
            // The turn above lists the files already; conflicts need an answer.
            open={!collapsed() || conflicted()}
            onOpenChange={expand}
            headerClass="px-3 py-2"
            padding="none"
            actions={
              <div class="flex items-center gap-1">
                <TooltipArea content={review()!.verification.label}>
                  <span class="text-2xs text-[var(--salp-text-muted)]" role="status">
                    {review()!.verification.label}
                  </span>
                </TooltipArea>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={locked()}
                  onClick={() => decide('reject')}
                >
                  Reject
                </Button>
                <Button size="xs" tone="primary" disabled={locked()} onClick={() => decide('keep')}>
                  {thread()?.take ? 'Use this take' : thread()?.over ? 'Add all' : 'Keep all'}
                </Button>
              </div>
            }
          >
            <div class={classes('overflow-auto py-1', props.compact ? 'max-h-48' : 'max-h-72')}>
              <For each={review()!.groups} keyed={group => group.id}>
                {group => (
                  <div class="py-1">
                    <div class="flex min-h-7 items-center gap-2 px-3 text-xs">
                      <span class="min-w-0 flex-1 truncate font-medium">{group().title}</span>
                      <span class="text-[var(--salp-text-muted)]">{group().kind}</span>
                      <ToolbarButton
                        icon="undo-2"
                        label={`Reject ${group().title}`}
                        tooltip="Reject"
                        size="xs"
                        disabled={locked()}
                        onClick={() =>
                          decide(
                            'reject',
                            group().files.map(file => file.path)
                          )
                        }
                      />
                      <ToolbarButton
                        icon="check"
                        label={`Keep ${group().title}`}
                        tooltip="Keep"
                        size="xs"
                        disabled={locked()}
                        onClick={() =>
                          decide(
                            'keep',
                            group().files.map(file => file.path)
                          )
                        }
                      />
                    </div>
                    <For each={group().files} keyed={file => file.path}>
                      {file => (
                        <div>
                          <button
                            type="button"
                            aria-label={`Review ${file().path}`}
                            class="flex min-h-7 w-full cursor-pointer items-center gap-2 px-3 ps-7 text-start text-xs hover:bg-[var(--salp-state-hover)]"
                            onClick={() =>
                              ui.run({
                                type: 'openReview',
                                thread: props.threadId,
                                path: file().path
                              })
                            }
                          >
                            <AgentFileIcon path={file().path} />
                            <span
                              class={classes(
                                'min-w-0 flex-1 truncate',
                                file().action === 'deleted' && 'line-through'
                              )}
                            >
                              {file().path}
                            </span>
                            <Show when={file().concept !== group().kind}>
                              <span class="text-[var(--salp-text-muted)]">{file().concept}</span>
                            </Show>
                            <LineCounts added={file().added} removed={file().removed} />
                            <span class="font-mono text-[var(--salp-text-muted)]">
                              {file().action === 'created'
                                ? 'A'
                                : file().action === 'deleted'
                                  ? 'D'
                                  : 'M'}
                            </span>
                          </button>
                          <Show when={file().error}>
                            <div
                              role="alert"
                              class="flex items-center gap-2 px-3 ps-7 pb-1 text-2xs text-[var(--salp-warning)]"
                            >
                              <span class="flex-1">{file().error}</span>
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={locked()}
                                onClick={() => decide('keep', [file().path], 'draft')}
                              >
                                Use the agent’s
                              </Button>
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={locked()}
                                onClick={() => decide('keep', [file().path], 'project')}
                              >
                                {thread()?.over ? 'Use the other' : 'Use mine'}
                              </Button>
                            </div>
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>
                )}
              </For>
              <Show when={!props.compact && review()!.issues.length}>
                <ul class="border-t border-[var(--salp-border)] px-3 py-2 font-mono text-2xs text-[var(--salp-text-muted)]">
                  <For each={review()!.issues.slice(0, 6)}>{line => <li>{line}</li>}</For>
                </ul>
              </Show>
              <Show when={review()!.verification.detail}>
                <p class="px-3 py-2 text-2xs text-[var(--salp-text-muted)]">
                  {review()!.verification.detail}
                </p>
              </Show>
            </div>
            <footer class="flex items-center gap-2 border-t border-[var(--salp-border)] px-3 py-2">
              <Button
                size="xs"
                variant="ghost"
                disabled={locked() || running() || review()!.verificationRunning}
                onClick={() => decide('recheck')}
              >
                Recheck
              </Button>
              <Show when={ui.state.native}>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={locked()}
                  onClick={() => ui.run({ type: 'test', thread: props.threadId })}
                >
                  {ui.state.testing === props.threadId ? 'Test again' : 'Test'}
                </Button>
              </Show>
            </footer>
          </CollapsibleCard>
        )}
      </Show>
    </>
  )
}

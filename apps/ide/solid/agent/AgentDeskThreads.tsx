import { createMemo, For, Show } from 'solid-js'
import { Button, Icon, ToolbarButton, classes } from '@salplabs/ui'
import { threadActivity } from './AgentActivity'
import { useAgent } from './AgentContext'
import { AgentTakes } from './AgentTakes'
import type { AgentThreadView } from '../runtime/agent/agentView'
import { THREAD_ICONS, THREAD_TONES, TONE_COLORS } from './threadTone'

const ROWS = 8

const fileCount = (thread: AgentThreadView) =>
  thread.review?.groups.reduce((sum, group) => sum + group.files.length, 0) ?? 0

/** How soon a thread needs the user's eyes. */
function rank(thread: AgentThreadView): number {
  if (thread.run?.approval || thread.run?.question) return 0
  if (thread.review) return 1
  if (thread.run) return 2
  return thread.status ? 3 : 4
}

/** What the project's threads do now, drawn from their state: no agent has to be asked. */
export function AgentDeskThreads() {
  const ui = useAgent()
  const live = createMemo(() =>
    ui.threads().filter(thread => !thread.desk && !thread.side && !thread.archived)
  )
  const partsOf = createMemo(() => {
    const parts = new Map<string, AgentThreadView[]>()
    for (const thread of live()) {
      const job = thread.over?.id
      if (!job) continue
      const siblings = parts.get(job)
      if (siblings) siblings.push(thread)
      else parts.set(job, [thread])
    }
    return parts
  })
  const parts = (job: string) => partsOf().get(job) ?? []
  const open = createMemo(() =>
    live()
      .filter(
        thread =>
          !thread.take &&
          (thread.run ||
            thread.review ||
            thread.rest ||
            thread.status ||
            (thread.job && parts(thread.id).some(part => part.run || part.waiting)))
      )
      .sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt)
  )
  const jobsWithTakes = createMemo(() => [
    ...new Set(live().flatMap(thread => (thread.take && thread.over ? [thread.over.id] : [])))
  ])
  const glyph = (thread: AgentThreadView) => {
    if (thread.status && !(thread.status.kind === 'done' && thread.review))
      return {
        icon: THREAD_ICONS[thread.status.kind],
        color: TONE_COLORS[THREAD_TONES[thread.status.kind]]
      }
    if (thread.review) return { icon: 'git-compare-arrows', color: TONE_COLORS.accent }
    return {
      icon: thread.rest ? 'moon' : thread.job ? 'layers' : 'message-square',
      color: TONE_COLORS.neutral
    }
  }
  const detail = (thread: AgentThreadView) => {
    if (thread.run) return threadActivity(thread)
    if (thread.rest) return thread.rest
    if (thread.job) {
      const all = parts(thread.id)
      const left = all.filter(part => part.run || part.waiting).length
      if (left) return `${all.length - left} of ${all.length} parts done`
    }
    const files = fileCount(thread)
    if (files) return `${files} file${files === 1 ? '' : 's'} to review`
    return thread.status?.label ?? ''
  }
  const locked = (thread: AgentThreadView) => thread.reviewing || ui.agent.changes.loading.value
  return (
    <>
      <For each={jobsWithTakes()}>{job => <AgentTakes jobId={job} />}</For>
      <Show when={open().length}>
        <section aria-label="Threads" class="space-y-0.5">
          <For each={open().slice(0, ROWS)} keyed={thread => thread.id}>
            {thread => (
              <div class="group flex min-h-8 items-center gap-1 rounded-lg pe-1 hover:bg-[var(--salp-state-hover)]">
                <button
                  type="button"
                  aria-label={`Show ${thread().title}`}
                  class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-start text-xs"
                  onClick={() => ui.agent.desk.show(thread().id)}
                >
                  <Icon
                    name={glyph(thread()).icon}
                    size={14}
                    class={classes(
                      'shrink-0',
                      thread().status?.kind === 'working' && 'motion-safe:animate-spin'
                    )}
                    style={{ color: glyph(thread()).color }}
                  />
                  <span class="max-w-[60%] shrink-0 truncate font-medium">{thread().title}</span>
                  <span class="min-w-0 flex-1 truncate text-[var(--salp-text-muted)]">
                    {detail(thread())}
                  </span>
                </button>
                <Show when={thread().waiting}>
                  <ToolbarButton
                    icon="play"
                    label={`Start ${thread().title} now`}
                    tooltip="Start now"
                    size="xs"
                    onClick={() => ui.agent.actions.wake(thread().id)}
                  />
                </Show>
                <Show when={thread().review && !thread().run}>
                  <Show when={ui.agent.providers.native}>
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={`Test the changes of ${thread().title}`}
                      disabled={locked(thread())}
                      onClick={() => ui.run(() => ui.agent.test.start(thread().id))}
                    >
                      {ui.agent.test.shown() === thread().id ? 'Test again' : 'Test'}
                    </Button>
                  </Show>
                  <Button
                    size="xs"
                    variant="outline"
                    aria-label={`${thread().over ? 'Add' : 'Keep'} the changes of ${thread().title}`}
                    disabled={locked(thread())}
                    onClick={() => ui.decide(thread().review!.id, 'keep')}
                  >
                    {thread().over ? 'Add' : 'Keep'}
                  </Button>
                </Show>
              </div>
            )}
          </For>
          <Show when={open().length > ROWS}>
            <p class="px-2 text-xs text-[var(--salp-text-muted)]">
              {`${open().length - ROWS} more in the Agent panel`}
            </p>
          </Show>
        </section>
      </Show>
    </>
  )
}

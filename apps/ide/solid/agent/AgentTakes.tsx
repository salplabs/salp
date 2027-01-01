import { createMemo, For, Show } from 'solid-js'
import { AgentStatus, Button, Icon, classes } from '@salplabs/ui'
import { useAgent } from './AgentContext'
import { crispWhenSmall } from './AgentOutcome'
import { THREAD_TONES } from './threadTone'
import type { AgentThreadView } from '../runtime/agent/agentView'

/** What a take made, by kind: its model, its texture and so on. */
function kinds(take: AgentThreadView): { concept: string; paths: string[] }[] {
  const paths = new Map<string, string[]>()
  for (const group of take.review?.groups ?? [])
    for (const { concept, path } of group.files) {
      const known = paths.get(concept)
      if (known) known.push(path)
      else paths.set(concept, [path])
    }
  return [...paths].map(([concept, paths]) => ({ concept, paths }))
}

/** A job's takes side by side. The user uses one, or mixes them kind by kind. */
export function AgentTakes(props: { jobId: string }) {
  const ui = useAgent()
  const takes = createMemo(() =>
    ui
      .threads()
      .filter(thread => thread.take && thread.over?.id === props.jobId && !thread.archived)
      .sort((a, b) => a.take!.letter.localeCompare(b.take!.letter))
  )
  const job = () => ui.thread(props.jobId)
  const locked = () => takes().some(take => take.reviewing) || !!job()?.run || !!job()?.reviewing
  const working = () => takes().some(take => take.run || take.waiting)
  return (
    <Show when={takes().length}>
      <section
        aria-label={`Takes of ${job()?.title ?? 'this job'}`}
        class="space-y-2 rounded-xl border border-[var(--salp-border)] p-3"
      >
        <div class="flex items-center gap-2 text-xs">
          <Icon name="images" size={14} class="shrink-0 text-[var(--salp-text-muted)]" />
          <span class="min-w-0 flex-1 truncate font-medium">{job()?.title}</span>
          <Button
            size="xs"
            variant="ghost"
            disabled={locked() || working()}
            onClick={() => ui.agent.review.closeTakes(props.jobId)}
          >
            Done
          </Button>
        </div>
        <div class="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2">
          <For each={takes()} keyed={take => take.id}>
            {take => {
              const letter = () => take().take!.letter
              const picked = (paths: string[]) =>
                paths.length > 0 && paths.every(path => take().take!.picked.includes(path))
              const made = createMemo(() => kinds(take()))
              const all = createMemo(() => made().flatMap(kind => kind.paths))
              const use = (paths?: string[]) =>
                ui.run(() => ui.agent.review.useTake(take().id, paths))
              return (
                <article
                  aria-label={`Take ${letter()}`}
                  class={classes(
                    'flex min-w-0 flex-col gap-2 rounded-lg border p-2',
                    picked(all()) ? 'border-[var(--salp-accent)]' : 'border-[var(--salp-border)]'
                  )}
                >
                  <button
                    type="button"
                    aria-label={`Open take ${letter()}`}
                    class="flex h-28 w-full cursor-pointer items-center justify-center overflow-hidden rounded-md bg-[var(--salp-surface-muted)]"
                    onClick={() => ui.agent.actions.open(take().id)}
                  >
                    <Show
                      when={take().take!.image}
                      fallback={
                        <Icon name="image" size={18} class="text-[var(--salp-text-dimmed)]" />
                      }
                    >
                      {image => (
                        <img
                          src={`data:${image().mimeType};base64,${image().data}`}
                          alt={`Take ${letter()}`}
                          class="h-full w-full object-contain"
                          onLoad={crispWhenSmall}
                        />
                      )}
                    </Show>
                  </button>
                  <div class="flex min-h-5 items-center gap-2 text-xs">
                    <span class="font-medium">{letter()}</span>
                    <span class="min-w-0 flex-1 truncate text-[var(--salp-text-muted)]">
                      <Show when={!take().rest} fallback={take().rest}>
                        <Show when={take().status}>
                          {status => (
                            <AgentStatus
                              label={status().label}
                              tone={THREAD_TONES[status().kind]}
                              busy={status().kind === 'working'}
                            />
                          )}
                        </Show>
                      </Show>
                    </span>
                  </div>
                  <Show when={take().review && !take().run}>
                    <div class="flex flex-wrap gap-1">
                      <Button
                        size="xs"
                        tone="primary"
                        disabled={locked() || picked(all())}
                        onClick={() => use()}
                      >
                        {picked(all()) ? 'In use' : 'Use this'}
                      </Button>
                      <Show when={ui.agent.providers.native}>
                        <Button
                          size="xs"
                          variant="outline"
                          aria-label={`Test take ${letter()}`}
                          disabled={locked()}
                          onClick={() => ui.run(() => ui.agent.test.start(take().id))}
                        >
                          {ui.agent.test.shown() === take().id ? 'Test again' : 'Test'}
                        </Button>
                      </Show>
                      <Show when={made().length > 1}>
                        <For each={made()} keyed={kind => kind.concept}>
                          {kind => (
                            <Button
                              size="xs"
                              variant={picked(kind().paths) ? 'soft' : 'outline'}
                              aria-label={`Use the ${kind().concept.toLowerCase()} of take ${letter()}`}
                              aria-pressed={picked(kind().paths) ? 'true' : 'false'}
                              disabled={locked() || picked(kind().paths)}
                              onClick={() => use(kind().paths)}
                            >
                              {kind().concept}
                            </Button>
                          )}
                        </For>
                      </Show>
                    </div>
                  </Show>
                </article>
              )
            }}
          </For>
        </div>
      </section>
    </Show>
  )
}

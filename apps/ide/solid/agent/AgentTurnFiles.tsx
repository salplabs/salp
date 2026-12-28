import { createMemo, createSignal, For, Show } from 'solid-js'
import { Button, classes } from '@salpland/ui'
import type { AgentFileSummary } from '../../app/workbench/agent/threads'
import { useAgentUi } from './AgentContext'
import { AgentFileIcon } from './AgentFileIcon'
import type { AgentThreadView } from './contracts'

/** Files shown before the rest folds. */
const SHOWN = 6

export function LineCounts(props: { added: number; removed: number }) {
  const name = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`
  return (
    <Show when={props.added || props.removed}>
      <span
        role="img"
        aria-label={`${name(props.added, 'addition')}, ${name(props.removed, 'deletion')}`}
        class="flex shrink-0 gap-1.5 font-mono text-2xs tabular-nums"
      >
        <span class="text-[var(--salp-success)]">+{props.added}</span>
        <span class="text-[var(--salp-danger)]">−{props.removed}</span>
      </span>
    </Show>
  )
}

/** The files one turn changed. Those still in review open their comparison, kept ones the file. */
export function AgentTurnFiles(props: { thread: AgentThreadView; files: AgentFileSummary[] }) {
  const ui = useAgentUi()
  const [all, setAll] = createSignal(false)
  const total = (side: 'added' | 'removed') =>
    props.files.reduce((sum, file) => sum + file[side], 0)
  const pending = createMemo(
    () =>
      new Set(
        props.thread.review?.groups.flatMap(group => group.files.map(file => file.path)) ?? []
      )
  )
  const open = (file: AgentFileSummary) => {
    if (pending().has(file.path))
      ui.run({ type: 'openReview', thread: props.thread.id, path: file.path })
    else if (file.action !== 'deleted') ui.run({ type: 'openFile', path: file.path })
  }
  return (
    <Show when={props.files.length}>
      <section
        aria-label="Files changed in this turn"
        class="mt-1 overflow-hidden rounded-xl border border-[var(--salp-border)] text-xs"
      >
        <header class="flex items-center gap-2 px-3 py-1.5 text-[var(--salp-text-muted)]">
          <span>{`${props.files.length} ${props.files.length === 1 ? 'file' : 'files'} changed`}</span>
          <LineCounts added={total('added')} removed={total('removed')} />
        </header>
        <For each={all() ? props.files : props.files.slice(0, SHOWN)} keyed={file => file.path}>
          {file => (
            <button
              type="button"
              class="flex min-h-7 w-full cursor-pointer items-center gap-2 border-t border-[var(--salp-divider-color)] px-3 text-start outline-none hover:bg-[var(--salp-state-hover)] focus-visible:bg-[var(--salp-tab-focus)]"
              onClick={() => open(file())}
            >
              <AgentFileIcon path={file().path} />
              <span
                class={classes(
                  'min-w-0 truncate text-[var(--salp-text-highlighted)]',
                  file().action === 'deleted' && 'line-through'
                )}
              >
                {file().path.split('/').pop()}
              </span>
              <span class="min-w-0 flex-1 truncate text-2xs text-[var(--salp-text-dimmed)]">
                {file().path.split('/').slice(0, -1).join('/')}
              </span>
              <LineCounts added={file().added} removed={file().removed} />
            </button>
          )}
        </For>
        <Show when={props.files.length > SHOWN}>
          <div class="border-t border-[var(--salp-divider-color)] px-1 py-0.5">
            <Button size="xs" variant="ghost" onClick={() => setAll(!all())}>
              {all() ? 'Show fewer' : `Show ${props.files.length - SHOWN} more`}
            </Button>
          </div>
        </Show>
      </section>
    </Show>
  )
}

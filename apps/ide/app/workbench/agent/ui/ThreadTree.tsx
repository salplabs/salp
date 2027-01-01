import { createMemo, Match, Show, Switch, untrack } from 'solid-js'
import { Elapsed } from './AgentActivity'
import { LineCounts } from './AgentTurnFiles'
import {
  Icon,
  SidebarInlineInput,
  TreeActionButton,
  TreeIcon,
  TreeIndent,
  TreeRow,
  classes,
  whileShown
} from '@salplabs/ui'
import { formatRelativeTime } from '~/shared/relativeTime'
import type { AgentThread } from '../threads/threads'
import type { ThreadNode } from '../threads/threadTree'
import { THREAD_ICONS, THREAD_TONES, TONE_COLORS } from '../threads/threadTone'
import type { AgentThreads } from '../threads/agentThreads'
import { PanelTree, panelMenuItems } from '~/shell/sidebar/ui/PanelTree'

/** Threads use the same focus, keyboard navigation and action slots as file and result lists. */
export function ThreadTree(props: {
  label: string
  nodes: ThreadNode<AgentThread>[]
  threads: AgentThreads
}) {
  const agent = () => props.threads.agent
  const nested = createMemo(() => props.nodes.some(node => node.children))
  return (
    <PanelTree
      revision={props.threads.revision()}
      label={props.label}
      items={props.nodes}
      itemKey={node => node.thread.id}
      rowHeight={44}
      rowLevel={node => node.level + 1}
      rowExpanded={node => (node.children ? props.threads.expanded(node.thread.id) : undefined)}
      onExpand={node => props.threads.expand(node.thread.id, true)}
      onCollapse={node => props.threads.expand(node.thread.id, false)}
      prepareMenu={id =>
        panelMenuItems(props.threads.rowMenu(id), item => props.threads.runMenu(item))
      }
      typeAheadLabel={node => node.thread.title}
      rowTooltip={node => node.thread.title}
      onOpen={({ thread }, options) => {
        if (options.repeat) agent().actions.beginRename(thread.id)
        else agent().actions.open(thread.id)
      }}
      onKeyDown={(event, node) => {
        if (!node) return
        if (event.key === 'F2') agent().actions.beginRename(node.thread.id)
        else if (event.key === 'Delete' || event.key === 'Backspace')
          agent().removal.archive(node.thread.id)
        else return
        event.preventDefault()
      }}
      renderRow={context => (
        <ThreadRow
          node={context.item}
          nested={nested()}
          selected={context.selected}
          focused={context.focused}
          threads={props.threads}
        />
      )}
    />
  )
}

function ThreadRow(props: {
  node: ThreadNode<AgentThread>
  /** Leaves room for the arrow that folds a thread's family. */
  nested: boolean
  selected: boolean
  focused: boolean
  threads: AgentThreads
}) {
  const agent = () => props.threads.agent
  const thread = createMemo(() => props.node.thread)
  const id = createMemo(() => thread().id)
  const status = whileShown(() => agent().states.statuses()[id()] ?? null)
  const run = whileShown(() => agent().runs.view(id()))
  const running = createMemo(() => !!run())
  const active = createMemo(() => agent().threads.activeId.value === id())
  const renaming = createMemo(() => agent().actions.renaming.value?.id === id())
  const busy = createMemo(
    () => agent().changes.loading.value || agent().review.inProgress.value.has(id())
  )
  // Read once per row: the summary makes the memos that this row follows.
  const summary = untrack(() => props.threads).summary(thread)
  const { review, aside } = summary
  const detail = whileShown(summary.detail)
  /** One glyph says what a thread needs; quiet ones only say what they are. */
  const glyph = () => {
    const now = status()?.kind
    if (aside() && now !== 'working') return { icon: 'moon', tone: 'neutral' } as const
    if (now && !(now === 'done' && review()))
      return { icon: THREAD_ICONS[now], tone: THREAD_TONES[now] }
    if (review()) return { icon: 'git-compare-arrows', tone: 'accent' } as const
    const { side, job } = thread()
    return {
      icon: side
        ? 'message-circle'
        : job
          ? 'layers'
          : props.node.level
            ? 'corner-down-right'
            : 'message-square',
      tone: 'neutral'
    } as const
  }
  const expanded = () => props.threads.expanded(id())
  const settleReview = (keep: boolean) => {
    const { accept, reject } = agent().review
    props.threads.run(() => (keep ? accept(id()) : reject(id())))
  }
  /** A button of the row; pressing it doesn't open the thread. */
  const press = (act: () => unknown) => (event: MouseEvent) => {
    event.stopPropagation()
    act()
  }
  return (
    <TreeRow
      label={thread().title}
      leading={
        <>
          <TreeIndent depth={props.node.level} step={16} />
          <Show when={props.nested}>
            <span class="flex size-4 shrink-0 items-center justify-center">
              <Show when={props.node.children}>
                <button
                  type="button"
                  tabindex={-1}
                  data-tree-action
                  aria-label={`${expanded() ? 'Hide' : 'Show'} threads of ${thread().title}`}
                  class="grid size-4 cursor-pointer place-items-center rounded border-0 bg-transparent p-0 text-[var(--salp-text-dimmed)] hover:text-[var(--salp-text-highlighted)]"
                  onClick={press(() => props.threads.expand(id(), !expanded()))}
                >
                  <Icon
                    name="chevron-right"
                    size={13}
                    class={classes(
                      'transition-transform duration-[var(--salp-motion-normal)] motion-reduce:transition-none',
                      expanded() && 'rotate-90'
                    )}
                  />
                </button>
              </Show>
            </span>
          </Show>
          <TreeIcon
            name={glyph().icon}
            color={TONE_COLORS[glyph().tone]}
            class={status()?.kind === 'working' ? 'motion-safe:animate-spin' : undefined}
          />
        </>
      }
      active={active()}
      selected={props.selected || active()}
      focused={props.focused}
      class="h-full"
      decorations={
        <Show
          when={review()}
          fallback={
            <Show when={!running()}>
              <span class="text-3xs font-normal text-[var(--salp-text-dimmed)]">
                {formatRelativeTime(new Date(thread().updatedAt).toISOString())}
              </span>
            </Show>
          }
        >
          {review => <LineCounts added={review().added} removed={review().removed} />}
        </Show>
      }
      actions={
        <Show when={!renaming()}>
          <Switch
            fallback={
              <TreeActionButton
                icon="archive"
                label={`Archive ${thread().title}`}
                tooltip="Archive"
                onClick={press(() => agent().removal.archive(id()))}
              />
            }
          >
            <Match when={running()}>
              <TreeActionButton
                icon="square"
                label="Stop agent"
                onClick={press(() => agent().runs.stop(id()))}
              />
            </Match>
            <Match when={review()}>
              <TreeActionButton
                icon="undo-2"
                label="Reject changes"
                disabled={busy()}
                onClick={press(() => settleReview(false))}
              />
              <TreeActionButton
                icon="check"
                label="Keep changes"
                disabled={busy()}
                onClick={press(() => settleReview(true))}
              />
            </Match>
            <Match when={status() && status()!.kind !== 'done'}>
              <TreeActionButton
                icon="check"
                label="Mark as done"
                onClick={press(() => agent().actions.settle(id()))}
              />
            </Match>
          </Switch>
        </Show>
      }
    >
      <Show
        when={renaming()}
        fallback={
          <span class="flex min-w-0 flex-col leading-[18px]">
            <span
              class={classes(
                'truncate',
                // Bold until read, like a mail.
                (status() || review()) && 'font-medium text-[var(--salp-text-highlighted)]'
              )}
            >
              {thread().title}
            </span>
            <span class="flex min-w-0 gap-1.5 text-2xs text-[var(--salp-text-muted)]">
              <Show
                when={
                  !aside() && !['working', 'done'].includes(status()?.kind ?? 'done') && status()
                }
              >
                {status => (
                  <span
                    class="shrink-0"
                    style={{ color: TONE_COLORS[THREAD_TONES[status().kind]] }}
                  >
                    {status().label}
                  </span>
                )}
              </Show>
              <span class="truncate">{detail()}</span>
              <Show when={run()}>{run => <Elapsed since={run().startedAt} />}</Show>
            </span>
          </span>
        }
      >
        <SidebarInlineInput
          value={agent().actions.renaming.value?.title ?? ''}
          label="Thread title"
          onValueChange={value => agent().actions.setNewTitle(value)}
          onCommit={() => agent().actions.commitRename()}
          onCancel={() => agent().actions.cancelRename()}
        />
      </Show>
    </TreeRow>
  )
}

import { Show } from 'solid-js'
import { Elapsed } from '../agent/AgentActivity'
import { LineCounts } from '../agent/AgentTurnFiles'
import {
  Icon,
  SidebarInlineInput,
  TreeActionButton,
  TreeIcon,
  TreeIndent,
  TreeRow,
  classes
} from '@salpland/ui'
import { formatRelativeTime } from '~/utils/relativeTime'
import { THREAD_ICONS, THREAD_TONES, TONE_COLORS } from '../agent/threadTone'
import { PanelTree } from './PanelTree'
import type { AgentPanelCommands, AgentPanelSnapshot, AgentThreadRow } from './contracts'

/** One glyph says what a thread needs; quiet ones only say what they are. */
function glyph(thread: AgentThreadRow): { icon: string; color: string } {
  const { status } = thread
  if (thread.aside && status?.kind !== 'working')
    return { icon: 'moon', color: TONE_COLORS.neutral }
  if (status && !(status.kind === 'done' && thread.review))
    return { icon: THREAD_ICONS[status.kind], color: TONE_COLORS[THREAD_TONES[status.kind]] }
  if (thread.review) return { icon: 'git-compare-arrows', color: TONE_COLORS.accent }
  return {
    icon: thread.side
      ? 'message-circle'
      : thread.job
        ? 'layers'
        : thread.level
          ? 'corner-down-right'
          : 'message-square',
    color: TONE_COLORS.neutral
  }
}

/** The second line: what it does now, waits for, or said last. */
function detail(thread: AgentThreadRow): string {
  if (thread.run) return thread.run.activity
  if (thread.aside) return thread.aside
  if (thread.review) return thread.review.label
  return thread.outcome
}

/** Threads use the same focus, keyboard navigation and action slots as file and result lists. */
export function AgentThreads(props: {
  label: string
  threads: AgentThreadRow[]
  state: AgentPanelSnapshot
  commands: AgentPanelCommands
}) {
  const nested = () => props.threads.some(thread => thread.expanded !== null)
  return (
    <PanelTree
      revision={props.state.revision}
      label={props.label}
      items={props.threads}
      itemKey={thread => thread.id}
      rowHeight={44}
      rowLevel={thread => thread.level + 1}
      rowExpanded={thread => thread.expanded ?? undefined}
      onExpand={thread => props.commands.expand(thread.id, true)}
      onCollapse={thread => props.commands.expand(thread.id, false)}
      prepareMenu={props.commands.prepareMenu}
      runMenu={props.commands.runMenu}
      typeAheadLabel={thread => thread.title}
      rowTooltip={thread => thread.title}
      onOpen={(thread, options) => {
        if (options.repeat) props.commands.beginRename(thread.id)
        else props.commands.open(thread.id)
      }}
      onKeyDown={(event, thread) => {
        if (event.key === 'F2' && thread) {
          event.preventDefault()
          props.commands.beginRename(thread.id)
        } else if ((event.key === 'Delete' || event.key === 'Backspace') && thread) {
          event.preventDefault()
          props.commands.archive(thread.id)
        }
      }}
      renderRow={context => (
        <TreeRow
          label={context.item.title}
          leading={
            <>
              <TreeIndent depth={context.item.level} step={16} />
              <Show when={nested()}>
                <span class="flex size-4 shrink-0 items-center justify-center">
                  <Show when={context.item.expanded !== null}>
                    <button
                      type="button"
                      tabindex={-1}
                      data-tree-action
                      aria-label={`${context.item.expanded ? 'Hide' : 'Show'} threads of ${context.item.title}`}
                      class="grid size-4 cursor-pointer place-items-center rounded border-0 bg-transparent p-0 text-[var(--salp-text-dimmed)] hover:text-[var(--salp-text-highlighted)]"
                      onClick={event => {
                        event.stopPropagation()
                        props.commands.expand(context.item.id, !context.item.expanded)
                      }}
                    >
                      <Icon
                        name="chevron-right"
                        size={13}
                        class={classes(
                          'transition-transform duration-[var(--salp-motion-normal)] motion-reduce:transition-none',
                          context.item.expanded && 'rotate-90'
                        )}
                      />
                    </button>
                  </Show>
                </span>
              </Show>
              <TreeIcon
                name={glyph(context.item).icon}
                color={glyph(context.item).color}
                class={
                  context.item.status?.kind === 'working' ? 'motion-safe:animate-spin' : undefined
                }
              />
            </>
          }
          active={context.item.active}
          selected={context.selected || context.item.active}
          focused={context.focused}
          class="h-full"
          decorations={
            <Show
              when={context.item.review}
              fallback={
                <Show when={!context.item.run}>
                  <span class="text-3xs font-normal text-[var(--salp-text-dimmed)]">
                    {formatRelativeTime(new Date(context.item.updatedAt).toISOString())}
                  </span>
                </Show>
              }
            >
              {review => <LineCounts added={review().added} removed={review().removed} />}
            </Show>
          }
          actions={
            <Show when={props.state.rename?.id !== context.item.id}>
              <Show when={context.item.run}>
                <TreeActionButton
                  icon="square"
                  label="Stop agent"
                  onClick={event => {
                    event.stopPropagation()
                    props.commands.stop(context.item.id)
                  }}
                />
              </Show>
              <Show when={!context.item.run && context.item.review}>
                {review => (
                  <>
                    <TreeActionButton
                      icon="undo-2"
                      label="Reject changes"
                      disabled={review().busy}
                      onClick={event => {
                        event.stopPropagation()
                        props.commands.review(review().id, false)
                      }}
                    />
                    <TreeActionButton
                      icon="check"
                      label="Keep changes"
                      disabled={review().busy}
                      onClick={event => {
                        event.stopPropagation()
                        props.commands.review(review().id, true)
                      }}
                    />
                  </>
                )}
              </Show>
              <Show when={!context.item.run && !context.item.review}>
                <Show
                  when={context.item.status && context.item.status.kind !== 'done'}
                  fallback={
                    <TreeActionButton
                      icon="archive"
                      label={`Archive ${context.item.title}`}
                      tooltip="Archive"
                      onClick={event => {
                        event.stopPropagation()
                        props.commands.archive(context.item.id)
                      }}
                    />
                  }
                >
                  <TreeActionButton
                    icon="check"
                    label="Mark as done"
                    onClick={event => {
                      event.stopPropagation()
                      props.commands.settle(context.item.id)
                    }}
                  />
                </Show>
              </Show>
            </Show>
          }
        >
          <Show
            when={props.state.rename?.id === context.item.id}
            fallback={
              <span class="flex min-w-0 flex-col leading-[18px]">
                <span
                  class={classes(
                    'truncate',
                    // Bold until read, like a mail.
                    (context.item.status || context.item.review) &&
                      'font-medium text-[var(--salp-text-highlighted)]'
                  )}
                >
                  {context.item.title}
                </span>
                <span class="flex min-w-0 gap-1.5 text-2xs text-[var(--salp-text-muted)]">
                  <Show
                    when={
                      !context.item.aside &&
                      !['working', 'done'].includes(context.item.status?.kind ?? 'done') &&
                      context.item.status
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
                  <span class="truncate">{detail(context.item)}</span>
                  <Show when={context.item.run}>{run => <Elapsed since={run().startedAt} />}</Show>
                </span>
              </span>
            }
          >
            <SidebarInlineInput
              value={props.state.rename?.value ?? ''}
              label="Thread title"
              onValueChange={value => props.commands.rename(value)}
              onCommit={() => props.commands.settleRename(true)}
              onCancel={() => props.commands.settleRename(false)}
            />
          </Show>
        </TreeRow>
      )}
    />
  )
}

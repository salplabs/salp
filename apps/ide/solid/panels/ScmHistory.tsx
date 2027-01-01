import { createSignal, Show } from 'solid-js'
import {
  Button,
  createCopyFeedback,
  Popover,
  Empty,
  SidebarNotice,
  TreeActionButton,
  TreeRow
} from '@salplabs/ui'
import type { GitHistoryEntry } from '@salplabs/ide-runtime/protocol'
import { formatRelativeTime } from '~/utils/relativeTime'
import { PanelTree } from './PanelTree'
import type { SourceControl } from '../runtime/panels/sourceControl'

function CopyCommitId(props: { hash: string }) {
  const feedback = createCopyFeedback()
  return (
    <>
      <Button
        size="xs"
        variant="ghost"
        icon={feedback.icon()}
        onClick={() => void feedback.copy(props.hash)}
      >
        {feedback.label({ idle: 'Copy Commit ID', copied: 'Commit ID copied' })}
      </Button>
      <feedback.Status copied="Commit ID copied" />
    </>
  )
}

function CommitRow(props: { entry: GitHistoryEntry; selected: boolean; focused: boolean }) {
  // The list reuses the row for other commits, which start closed.
  const [open, setOpen] = createSignal(() => (props.entry.hash, false))
  return (
    <TreeRow
      flat
      label={props.entry.subject}
      icon="git-commit-horizontal"
      selected={props.selected}
      focused={props.focused}
      description={`${props.entry.author} · ${formatRelativeTime(props.entry.date)}`}
      decorations={
        <span class="font-mono text-3xs text-[var(--salp-text-dimmed)]">
          {props.entry.shortHash}
        </span>
      }
      actions={
        <Popover
          open={open()}
          onOpenChange={setOpen}
          renderTrigger={attributes => (
            <TreeActionButton
              {...attributes}
              icon="ellipsis"
              label={`Details for ${props.entry.shortHash}`}
            />
          )}
          ariaLabel={`Details for ${props.entry.shortHash}`}
          title={props.entry.subject}
        >
          <div class="flex max-w-80 flex-col gap-2 text-xs">
            <p>
              {props.entry.author} {props.entry.authorEmail ? `<${props.entry.authorEmail}>` : ''}
            </p>
            <p>{new Date(props.entry.date).toLocaleString()}</p>
            <p class="whitespace-pre-wrap">{props.entry.body}</p>
            <code class="break-all select-text">{props.entry.hash}</code>
            <CopyCommitId hash={props.entry.hash} />
          </div>
        </Popover>
      }
    />
  )
}
export function ScmHistory(props: { scm: SourceControl }) {
  return (
    <>
      <Show when={props.scm.historyError()}>
        <SidebarNotice tone="danger">
          Could not load commit history: {props.scm.historyError()}
        </SidebarNotice>
        <Button
          variant="ghost"
          size="xs"
          loading={props.scm.historyLoading()}
          onClick={() => props.scm.retryHistory()}
        >
          Retry history
        </Button>
      </Show>
      <Show
        when={props.scm.history().length}
        fallback={
          <Show when={!props.scm.historyError()}>
            <Empty
              variant="sidebar"
              compact
              icon="git-commit-horizontal"
              title={props.scm.historyLoading() ? 'Loading history…' : 'No commits yet'}
            />
          </Show>
        }
      >
        <PanelTree
          items={props.scm.history()}
          itemKey={entry => entry.hash}
          label="Git history"
          revision={props.scm.revision()}
          rowHeight={42}
          typeAheadLabel={entry => entry.subject}
          rowTooltip={entry => entry.subject}
          prepareMenu={key => props.scm.historyMenu(key)}
          runMenu={id => props.scm.runMenu(id)}
          renderRow={context => (
            <CommitRow entry={context.item} selected={context.selected} focused={context.focused} />
          )}
        />
      </Show>
      <Show when={props.scm.historyHasMore() && !props.scm.historyError()}>
        <Button
          variant="ghost"
          size="xs"
          loading={props.scm.historyLoading()}
          onClick={() => props.scm.loadMoreHistory()}
        >
          Load more commits
        </Button>
      </Show>
    </>
  )
}

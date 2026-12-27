import { Show } from 'solid-js'
import {
  Button,
  ButtonGroup,
  Menu,
  SidebarNotice,
  Textarea,
  Tooltip,
  TooltipArea,
  ToolbarButton
} from '@salpland/ui'
import type { SourceControlPanelCommands, SourceControlPanelSnapshot } from './contracts'

export function ScmCommit(props: {
  state: SourceControlPanelSnapshot
  commands: SourceControlPanelCommands
  checkout: () => void
  messageRef: (element: HTMLTextAreaElement) => void
}) {
  const conflicts = () => props.state.status?.entries.filter(entry => entry.conflict).length ?? 0
  const sequence = () => (props.state.status?.rebaseInProgress ? 'Rebase' : 'Merge')
  const staged = () =>
    props.state.status?.entries.some(entry => entry.staged && !entry.conflict) ?? false
  const ahead = () => props.state.status?.ahead ?? 0
  const behind = () => props.state.status?.behind ?? 0
  const branch = () =>
    props.state.status?.detached
      ? (props.state.status.head?.slice(0, 8) ?? 'HEAD')
      : (props.state.status?.branch ?? 'No branch')
  return (
    <div class="flex shrink-0 flex-col gap-1.5 px-2 pb-2">
      <Show when={props.state.status?.mergeInProgress || props.state.status?.rebaseInProgress}>
        <SidebarNotice
          tone="warning"
          icon="git-merge"
          actions={
            <>
              <Button
                size="xs"
                disabled={props.state.busy || conflicts() > 0}
                onClick={() => props.commands.act('continue')}
              >
                Continue
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={props.state.busy}
                onClick={() => props.commands.act('requestAbort')}
              >
                Abort…
              </Button>
            </>
          }
        >
          {`${sequence()} in progress · ${conflicts()} unresolved ${conflicts() === 1 ? 'file' : 'files'}`}
        </SidebarNotice>
      </Show>
      <div class="flex items-center gap-1">
        <Tooltip
          type="description"
          content={
            props.state.status?.upstream ? `${branch()} → ${props.state.status.upstream}` : branch()
          }
          trigger={attributes => (
            <Button
              {...attributes}
              variant="ghost"
              size="xs"
              icon={props.state.status?.detached ? 'git-commit-horizontal' : 'git-branch'}
              trailingIcon="chevron-down"
              disabled={props.state.busy}
              onClick={props.checkout}
            >
              {branch()}
            </Button>
          )}
        />
        <span class="min-w-0 flex-1" />
        <Show when={ahead() || behind()}>
          <TooltipArea
            class="text-2xs text-[var(--salp-text-muted)] tabular-nums"
            content={`${behind()} incoming, ${ahead()} outgoing`}
          >
            {behind() ? `${behind()}↓ ` : ''}
            {ahead() ? `${ahead()}↑` : ''}
          </TooltipArea>
        </Show>
      </div>
      <Show when={conflicts() > 0}>
        <SidebarNotice tone="danger" icon="git-merge">
          {`Resolve ${conflicts()} conflicted ${conflicts() === 1 ? 'file' : 'files'}, then stage them to continue.`}
        </SidebarNotice>
      </Show>
      <Textarea
        ariaLabel="Commit message"
        placeholder={
          props.state.status?.branch
            ? `Message (⌘/Ctrl Enter to commit on “${props.state.status.branch}”)`
            : 'Commit message'
        }
        value={props.state.message}
        onValueChange={value => props.commands.setMessage(value)}
        rows={1}
        autoResize
        maxRows={8}
        disabled={props.state.busy}
        inputRef={props.messageRef}
        inputProps={{
          onKeyDown: event => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              if (props.state.canCommit && !props.state.busy) props.commands.commit()
            }
          }
        }}
      />
      <ButtonGroup block ariaLabel="Commit">
        <Tooltip
          type="description"
          content={staged() ? 'Commit staged changes' : 'Stage all changes and commit'}
          shortcuts={['mod', 'enter']}
          trigger={attributes => (
            <Button
              {...attributes}
              variant="solid"
              tone="primary"
              icon="check"
              disabled={!props.state.canCommit}
              loading={props.state.busy}
              onClick={() => props.commands.commit()}
            >
              {staged() ? 'Commit' : 'Commit All'}
            </Button>
          )}
        />
        <Menu
          ariaLabel="Commit actions"
          disabled={props.state.busy || !props.state.status?.entries.length}
          renderTrigger={attributes => (
            <ToolbarButton
              {...attributes}
              icon="chevron-down"
              label="Commit actions"
              tone="primary"
              variant="solid"
              disabled={props.state.busy || !props.state.status?.entries.length}
            />
          )}
          groups={[
            [
              {
                id: 'commit',
                label: 'Commit',
                disabled: !props.state.canCommit,
                onSelect: () => props.commands.commit()
              },
              {
                id: 'all',
                label: 'Commit All',
                disabled: !props.state.canCommit,
                onSelect: () => props.commands.commit({ all: true })
              },
              {
                id: 'push',
                label: 'Commit & Push',
                disabled: !props.state.canCommit || !props.state.status?.upstream,
                onSelect: () => props.commands.commit({ push: true })
              }
            ]
          ]}
        />
      </ButtonGroup>
      <Show
        when={ahead() || behind()}
        fallback={
          <Show
            when={
              props.state.status?.branch &&
              !props.state.status.upstream &&
              !props.state.status.detached
            }
          >
            <Button
              block
              variant="soft"
              icon="cloud-upload"
              disabled={props.state.busy}
              onClick={() => props.commands.act('publish')}
            >
              Publish Branch…
            </Button>
          </Show>
        }
      >
        <Button
          block
          variant="soft"
          icon="refresh-ccw"
          disabled={props.state.busy}
          onClick={() => props.commands.act('sync')}
        >
          {`Sync Changes ${behind() ? `${behind()}↓ ` : ''}${ahead() ? `${ahead()}↑` : ''}`.trim()}
        </Button>
      </Show>
      <Show when={props.state.error}>
        <SidebarNotice tone="danger">{props.state.error}</SidebarNotice>
      </Show>
    </div>
  )
}

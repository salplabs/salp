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
import type { SourceControl } from '../runtime/panels/sourceControl'

export function ScmCommit(props: {
  scm: SourceControl
  checkout: () => void
  messageRef: (element: HTMLTextAreaElement) => void
}) {
  const conflicts = () => props.scm.groups().merge.length
  const sequence = () => (props.scm.status()?.rebaseInProgress ? 'Rebase' : 'Merge')
  const staged = () => props.scm.groups().staged.length > 0
  const ahead = () => props.scm.status()?.ahead ?? 0
  const behind = () => props.scm.status()?.behind ?? 0
  const branch = () =>
    props.scm.status()?.detached
      ? (props.scm.status()?.head?.slice(0, 8) ?? 'HEAD')
      : (props.scm.status()?.branch ?? 'No branch')
  return (
    <div class="flex shrink-0 flex-col gap-1.5 px-2 pb-2">
      <Show when={props.scm.status()?.mergeInProgress || props.scm.status()?.rebaseInProgress}>
        <SidebarNotice
          tone="warning"
          icon="git-merge"
          actions={
            <>
              <Button
                size="xs"
                disabled={props.scm.busy() || conflicts() > 0}
                onClick={() => props.scm.continueSequence()}
              >
                Continue
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={props.scm.busy()}
                onClick={() => props.scm.requestAbort()}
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
            props.scm.status()?.upstream
              ? `${branch()} → ${props.scm.status()!.upstream}`
              : branch()
          }
          trigger={attributes => (
            <Button
              {...attributes}
              variant="ghost"
              size="xs"
              icon={props.scm.status()?.detached ? 'git-commit-horizontal' : 'git-branch'}
              trailingIcon="chevron-down"
              disabled={props.scm.busy()}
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
          props.scm.status()?.branch
            ? `Message (⌘/Ctrl Enter to commit on “${props.scm.status()!.branch}”)`
            : 'Commit message'
        }
        value={props.scm.message()}
        onValueChange={value => props.scm.setMessage(value)}
        rows={1}
        autoResize
        maxRows={8}
        disabled={props.scm.busy()}
        inputRef={props.messageRef}
        inputProps={{
          onKeyDown: event => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              if (props.scm.canCommit() && !props.scm.busy()) props.scm.commit()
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
              disabled={!props.scm.canCommit()}
              loading={props.scm.busy()}
              onClick={() => props.scm.commit()}
            >
              {staged() ? 'Commit' : 'Commit All'}
            </Button>
          )}
        />
        <Menu
          ariaLabel="Commit actions"
          disabled={props.scm.busy() || !props.scm.status()?.entries.length}
          renderTrigger={attributes => (
            <ToolbarButton
              {...attributes}
              icon="chevron-down"
              label="Commit actions"
              tone="primary"
              variant="solid"
              disabled={props.scm.busy() || !props.scm.status()?.entries.length}
            />
          )}
          groups={[
            [
              {
                id: 'commit',
                label: 'Commit',
                disabled: !props.scm.canCommit(),
                onSelect: () => props.scm.commit()
              },
              {
                id: 'all',
                label: 'Commit All',
                disabled: !props.scm.canCommit(),
                onSelect: () => props.scm.commit({ all: true })
              },
              {
                id: 'push',
                label: 'Commit & Push',
                disabled: !props.scm.canCommit() || !props.scm.status()?.upstream,
                onSelect: () => props.scm.commit({ push: true })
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
              props.scm.status()?.branch &&
              !props.scm.status()?.upstream &&
              !props.scm.status()?.detached
            }
          >
            <Button
              block
              variant="soft"
              icon="cloud-upload"
              disabled={props.scm.busy()}
              onClick={() => props.scm.publishBranch()}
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
          disabled={props.scm.busy()}
          onClick={() => props.scm.sync()}
        >
          {`Sync Changes ${behind() ? `${behind()}↓ ` : ''}${ahead() ? `${ahead()}↑` : ''}`.trim()}
        </Button>
      </Show>
      <Show when={props.scm.error()}>
        <SidebarNotice tone="danger">{props.scm.error()}</SidebarNotice>
      </Show>
    </div>
  )
}

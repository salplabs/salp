import { createSignal, Show } from 'solid-js'
import {
  ConfirmationDialog,
  Empty,
  SidebarSection,
  SidebarSections,
  SidebarView,
  SidebarViewChip
} from '@salpland/ui'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { PanelTree } from './PanelTree'
import { ScmBranchPicker } from './ScmBranchPicker'
import { ScmUnavailable } from './ScmUnavailable'
import { ScmCommit } from './ScmCommit'
import { ScmChangeRow, scmRowPath } from './ScmChangeRow'
import { ScmHistory } from './ScmHistory'
import { ScmPublishDialog } from './ScmPublishDialog'
import type { SourceControlPanelCommands, SourceControlPanelSnapshot, ScmAction } from './contracts'

/** Branch plus sync distance, so the header answers "where am I and am I up to date". */
function ScmHeaderMeta(props: { status: NonNullable<SourceControlPanelSnapshot['status']> }) {
  return (
    <>
      <SidebarViewChip
        icon="git-branch"
        label={
          <span class="max-w-32 truncate">
            {props.status.detached ? 'Detached' : props.status.branch}
          </span>
        }
      />
      <Show when={props.status.ahead}>
        <span aria-label={`${props.status.ahead} ahead`}>{`↑${props.status.ahead}`}</span>
      </Show>
      <Show when={props.status.behind}>
        <span aria-label={`${props.status.behind} behind`}>{`↓${props.status.behind}`}</span>
      </Show>
    </>
  )
}

export function SourceControlPanel(props: {
  state: SourceControlPanelSnapshot
  commands: SourceControlPanelCommands
}) {
  const [picker, setPicker] = createSignal<'checkout' | 'delete' | null>(null)
  let message: HTMLTextAreaElement | undefined
  useSidebarPanelFocus('sourceControl', () => message?.focus({ preventScroll: true }))
  const remoteActions = (['pull', 'push', 'sync', 'fetch'] as const).map(action => ({
    id: action,
    label: action.charAt(0).toUpperCase() + action.slice(1),
    icon:
      action === 'pull'
        ? 'arrow-down-to-line'
        : action === 'push'
          ? 'arrow-up-from-line'
          : 'refresh-cw',
    overflow: true,
    group: 'remote',
    run: () => props.commands.act(action)
  }))
  const changes = () =>
    props.state.status?.entries.some(
      entry => !entry.conflict && (entry.unstaged || entry.untracked)
    ) ?? false
  const staged = () =>
    props.state.status?.entries.some(
      entry => entry.staged && !entry.conflict && !entry.directory
    ) ?? false
  const unavailable = () => props.state.busy || !props.state.supported
  const act = (action: ScmAction) => props.commands.act(action)
  return (
    <SidebarView
      title="Source Control"
      icon="git-branch"
      eyebrow="Workspace"
      description="Review, stage, and ship your changes"
      meta={
        props.state.hasGit && props.state.supported && props.state.status?.branch ? (
          <ScmHeaderMeta status={props.state.status} />
        ) : undefined
      }
      busy={props.state.busy || props.state.loading}
      actions={[
        {
          id: 'refresh',
          label: 'Refresh Source Control',
          icon: 'refresh-cw',
          loading: props.state.loading,
          disabled: props.state.busy,
          run: () => act('refresh')
        },
        {
          id: 'mode',
          label: props.state.viewMode === 'tree' ? 'View as List' : 'View as Tree',
          icon: props.state.viewMode === 'tree' ? 'list' : 'list-tree',
          disabled: !props.state.supported,
          run: () => props.commands.setViewMode(props.state.viewMode === 'tree' ? 'list' : 'tree')
        },
        ...remoteActions.map(action => ({
          ...action,
          disabled: props.state.busy || !props.state.supported
        })),
        {
          id: 'checkout',
          label: 'Checkout to…',
          icon: 'git-branch',
          overflow: true,
          group: 'branch',
          disabled: props.state.busy || !props.state.supported,
          run: () => setPicker('checkout')
        },
        {
          id: 'delete-branch',
          label: 'Delete Branch…',
          icon: 'git-branch-minus',
          overflow: true,
          group: 'branch',
          disabled: unavailable() || !props.state.branches.some(branch => !branch.current),
          run: () => setPicker('delete')
        },
        {
          id: 'stage-all',
          label: 'Stage All Changes',
          icon: 'plus',
          overflow: true,
          group: 'changes',
          disabled: unavailable() || !changes(),
          run: () => act('stageAll')
        },
        {
          id: 'unstage-all',
          label: 'Unstage All Changes',
          icon: 'minus',
          overflow: true,
          group: 'changes',
          disabled: unavailable() || !staged(),
          run: () => act('unstageAll')
        },
        {
          id: 'discard-all',
          label: 'Discard All Changes',
          icon: 'undo-2',
          overflow: true,
          group: 'changes',
          color: 'error' as const,
          disabled: unavailable() || !changes(),
          run: () => act('discardAll')
        }
      ].filter(action => action.id === 'refresh' || (props.state.hasGit && props.state.supported))}
    >
      <Show
        when={props.state.hasGit && props.state.status && props.state.supported}
        fallback={<ScmUnavailable state={props.state} commands={props.commands} />}
      >
        <SidebarSections storageKey="scm">
          <SidebarSection
            id="changes"
            title="Changes"
            icon="file-pen"
            tone="warning"
            count={props.state.status?.entries.length}
          >
            <ScmCommit
              state={props.state}
              commands={props.commands}
              checkout={() => setPicker('checkout')}
              messageRef={element => {
                message = element
              }}
            />
            <Show
              when={props.state.rows.length}
              fallback={
                <Empty
                  variant="sidebar"
                  compact
                  icon="check"
                  title="No changes"
                  description="Your working tree matches the last commit."
                />
              }
            >
              <PanelTree
                items={props.state.rows}
                itemKey={row => row.key}
                label="Source control changes"
                rowTooltip={scmRowPath}
                revision={props.state.revision}
                rowLevel={row => (row.type === 'group' ? 1 : row.depth + 1)}
                rowExpanded={row => (row.type !== 'file' ? row.expanded : undefined)}
                onOpen={(row, options) => {
                  if (row.type === 'file' || !options.repeat) props.commands.open(row.key)
                }}
                onExpand={row => {
                  if (row.type !== 'file' && !row.expanded) props.commands.toggle(row.key)
                }}
                onCollapse={row => {
                  if (row.type !== 'file' && row.expanded) props.commands.toggle(row.key)
                }}
                onKeyDown={(event, row, selected) => {
                  if (event.key === ' ' && row) {
                    event.preventDefault()

                    props.commands.stage(
                      selected.some(item => item.key === row.key)
                        ? selected.map(item => item.key)
                        : [row.key]
                    )
                  }
                }}
                prepareMenu={(key, selected) => props.commands.prepareMenu(key, selected)}
                runMenu={id => props.commands.runMenu(id)}
                renderRow={context => (
                  <ScmChangeRow
                    row={context.item}
                    selected={context.selected}
                    focused={context.focused}
                    state={props.state}
                    commands={props.commands}
                  />
                )}
              />
            </Show>
          </SidebarSection>
          <SidebarSection id="commits" title="Commits" icon="history">
            <ScmHistory state={props.state} commands={props.commands} />
          </SidebarSection>
        </SidebarSections>
      </Show>
      <ScmBranchPicker
        state={props.state}
        commands={props.commands}
        mode={picker()}
        onClose={() => setPicker(null)}
      />
      <ScmPublishDialog state={props.state} commands={props.commands} />
      <ConfirmationDialog
        ticket={
          props.state.discard
            ? {
                id: props.state.discard.token,
                title: 'Discard changes?',
                description: `${props.state.discard.paths.length} files will be reverted${props.state.discard.untracked ? `; ${props.state.discard.untracked} untracked files will be deleted` : ''}. This cannot be undone.`,
                confirmLabel: 'Discard',
                danger: true
              }
            : null
        }
        onResolve={(token, confirmed) => props.commands.settleDiscard(Number(token), confirmed)}
      />
      <ConfirmationDialog
        ticket={
          props.state.abortToken !== null
            ? {
                id: props.state.abortToken,
                title: `Abort ${props.state.status?.rebaseInProgress ? 'rebase' : 'merge'}?`,
                description: 'The operation will be aborted and its worktree changes reset.',
                confirmLabel: 'Abort',
                danger: true
              }
            : null
        }
        onResolve={(token, confirmed) => props.commands.settleAbort(Number(token), confirmed)}
      />
    </SidebarView>
  )
}

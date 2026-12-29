import { createSignal, Show } from 'solid-js'
import type { GitFileStatus, GitStatus } from '@salpland/ide-runtime/protocol'
import {
  ConfirmationDialog,
  Empty,
  SidebarSection,
  SidebarSections,
  SidebarView,
  SidebarViewChip,
  type SidebarAction
} from '@salpland/ui'
import { useSidebarPanelFocus } from '../sidebar/SidebarContext'
import { PanelTree } from './PanelTree'
import { ScmBranchPicker } from './ScmBranchPicker'
import { ScmUnavailable } from './ScmUnavailable'
import { ScmCommit } from './ScmCommit'
import { ScmChangeRow, scmRowPath } from './ScmChangeRow'
import { ScmHistory } from './ScmHistory'
import { ScmPublishDialog } from './ScmPublishDialog'
import type { SourceControl } from '../runtime/panels/sourceControl'

/** Branch plus sync distance, so the header answers "where am I and am I up to date". */
function ScmHeaderMeta(props: { status: GitStatus }) {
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

export function SourceControlPanel(props: { scm: SourceControl }) {
  const [picker, setPicker] = createSignal<'checkout' | 'delete' | null>(null)
  let message: HTMLTextAreaElement | undefined
  useSidebarPanelFocus('sourceControl', () => message?.focus({ preventScroll: true }))
  const usable = () => props.scm.hasGit() && props.scm.supported()
  const changes = () => props.scm.groups().changes
  const staged = () => props.scm.groups().staged
  /** An action of the "More Actions" menu. */
  const more = (
    group: string,
    id: string,
    label: string,
    icon: string,
    run: () => unknown,
    enabled: () => boolean = () => true,
    color?: SidebarAction['color']
  ): SidebarAction => ({
    color,
    id,
    label,
    icon,
    group,
    overflow: true,
    get hidden() {
      return !usable()
    },
    get disabled() {
      return props.scm.busy() || !enabled()
    },
    run: () => void run()
  })
  const paths = (entries: readonly GitFileStatus[]) => entries.map(entry => entry.path)
  const actions: SidebarAction[] = [
    {
      id: 'refresh',
      label: 'Refresh Source Control',
      icon: 'refresh-cw',
      get loading() {
        return props.scm.refreshing()
      },
      get disabled() {
        return props.scm.busy()
      },
      run: () => props.scm.refresh()
    },
    {
      id: 'mode',
      get label() {
        return props.scm.viewMode() === 'tree' ? 'View as List' : 'View as Tree'
      },
      get icon() {
        return props.scm.viewMode() === 'tree' ? 'list' : 'list-tree'
      },
      get hidden() {
        return !usable()
      },
      run: () => props.scm.setViewMode(props.scm.viewMode() === 'tree' ? 'list' : 'tree')
    },
    more('remote', 'pull', 'Pull', 'arrow-down-to-line', () => props.scm.pull()),
    more('remote', 'push', 'Push', 'arrow-up-from-line', () => props.scm.push()),
    more('remote', 'sync', 'Sync', 'refresh-cw', () => props.scm.sync()),
    more('remote', 'fetch', 'Fetch', 'refresh-cw', () => props.scm.fetch()),
    more('branch', 'checkout', 'Checkout to…', 'git-branch', () => setPicker('checkout')),
    more(
      'branch',
      'delete-branch',
      'Delete Branch…',
      'git-branch-minus',
      () => setPicker('delete'),
      () => props.scm.branches().some(branch => !branch.current)
    ),
    more(
      'changes',
      'stage-all',
      'Stage All Changes',
      'plus',
      () => props.scm.stage(paths(changes())),
      () => changes().length > 0
    ),
    more(
      'changes',
      'unstage-all',
      'Unstage All Changes',
      'minus',
      () => props.scm.unstage(paths(staged())),
      () => staged().length > 0
    ),
    more(
      'changes',
      'discard-all',
      'Discard All Changes',
      'undo-2',
      () => props.scm.requestDiscard(changes()),
      () => changes().length > 0,
      'error'
    )
  ]
  return (
    <SidebarView
      title="Source Control"
      icon="git-branch"
      eyebrow="Workspace"
      description="Review, stage, and ship your changes"
      meta={
        usable() && props.scm.status()?.branch ? (
          <ScmHeaderMeta status={props.scm.status()!} />
        ) : undefined
      }
      busy={props.scm.busy() || props.scm.refreshing()}
      actions={actions}
    >
      <Show when={usable()} fallback={<ScmUnavailable scm={props.scm} />}>
        <SidebarSections storageKey="scm">
          <SidebarSection
            id="changes"
            title="Changes"
            icon="file-pen"
            tone="warning"
            count={props.scm.status()?.entries.length}
          >
            <ScmCommit
              scm={props.scm}
              checkout={() => setPicker('checkout')}
              messageRef={element => {
                message = element
              }}
            />
            <Show
              when={props.scm.rows().length}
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
                items={props.scm.rows()}
                itemKey={row => row.key}
                label="Source control changes"
                rowTooltip={scmRowPath}
                revision={props.scm.revision()}
                rowLevel={row => (row.type === 'group' ? 1 : row.depth + 1)}
                rowExpanded={row => (row.type !== 'file' ? row.expanded : undefined)}
                onOpen={(row, options) => {
                  if (row.type === 'file' || !options.repeat) props.scm.open(row.key)
                }}
                onExpand={row => {
                  if (row.type !== 'file' && !row.expanded) props.scm.toggle(row.key)
                }}
                onCollapse={row => {
                  if (row.type !== 'file' && row.expanded) props.scm.toggle(row.key)
                }}
                onKeyDown={(event, row, selected) => {
                  if (event.key === ' ' && row) {
                    event.preventDefault()

                    props.scm.stageRows(
                      selected.some(item => item.key === row.key)
                        ? selected.map(item => item.key)
                        : [row.key]
                    )
                  }
                }}
                prepareMenu={(key, selected) => props.scm.rowMenu(key, selected)}
                runMenu={id => props.scm.runMenu(id)}
                renderRow={context => (
                  <ScmChangeRow
                    row={context.item}
                    selected={context.selected}
                    focused={context.focused}
                    scm={props.scm}
                  />
                )}
              />
            </Show>
          </SidebarSection>
          <SidebarSection id="commits" title="Commits" icon="history">
            <ScmHistory scm={props.scm} />
          </SidebarSection>
        </SidebarSections>
      </Show>
      <ScmBranchPicker scm={props.scm} mode={picker()} onClose={() => setPicker(null)} />
      <ScmPublishDialog scm={props.scm} />
      <ConfirmationDialog
        ticket={props.scm.confirmation()}
        onResolve={(id, confirmed) => props.scm.settle(id, confirmed)}
      />
    </SidebarView>
  )
}

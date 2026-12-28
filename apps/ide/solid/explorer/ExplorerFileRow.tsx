import { createMemo, onSettled, Show } from 'solid-js'
import {
  Icon,
  TreeActionButton,
  TreeActionSpacer,
  SidebarInlineInput as ExplorerInlineInput,
  TreeRow
} from '@salpland/ui'
import type {
  ExplorerEntryRow,
  ExplorerGitDecoration,
  ExplorerIcon,
  ExplorerProblem
} from './contracts'
import type { SolidExplorerProps } from './types'
import { showRowMenu } from './explorerMenus'

import { lookupGitDecoration } from '../../app/utils/fileTree'
import { gitDecorationColor } from '../sidebar/decorations'

function explorerRowTitle(
  row: Pick<ExplorerEntryRow, 'path' | 'kind'>,
  problem: ExplorerProblem | undefined,
  git: ExplorerGitDecoration | undefined,
  agentChanged: boolean,
  unused: string | undefined
): string {
  if (!problem && !git && !unused && !agentChanged) return row.path
  let title = row.path
  if (problem) {
    const noun = problem.count === 1 ? 'problem' : 'problems'
    title += ` • ${row.kind === 'directory' ? 'Contains ' : ''}${problem.count} ${noun}`
  }
  if (git) title += ` • ${git.tooltip}`
  if (unused) title += ` • Unused: ${unused}`
  if (agentChanged)
    title +=
      row.kind === 'directory'
        ? ' • Contains agent changes to review'
        : ' • Changed by the agent, not yet reviewed'
  return title
}

export function ExplorerFileRow(
  props: SolidExplorerProps & {
    row: ExplorerEntryRow
    selected: boolean
    focused: boolean
    dropTarget: boolean
    /** Rows show before their hover actions mount. */
    actionsReady: boolean
  }
) {
  onSettled(() => {
    if (props.row.kind === 'file') props.commands.requestExplorerFileIcon(props.row.path)
  })
  const appearance = createMemo(
    (): ExplorerIcon =>
      props.row.icon ??
      props.state.icons[props.row.path] ?? {
        icon:
          props.row.kind === 'directory' ? (props.row.expanded ? 'folder-open' : 'folder') : 'file'
      },
    { equals: (previous, next) => previous.icon === next.icon && previous.color === next.color }
  )
  // Decorations change for few rows at a time. As memos, the others end here instead of
  // collecting and comparing all attributes of a row.
  const problem = createMemo(() => props.state.decorations.problems.get(props.row.path), {
    equals: (previous, next) =>
      previous?.count === next?.count && previous?.severity === next?.severity
  })
  const git = createMemo(
    () => lookupGitDecoration(props.state.decorations.git, props.row.path, props.row.kind),
    {
      equals: (previous, next) =>
        previous?.tooltip === next?.tooltip && previous?.tone === next?.tone
    }
  )
  const agentChanged = createMemo(() =>
    props.state.decorations.agentChangedPaths.has(props.row.path)
  )
  const unused = createMemo(() =>
    props.row.kind === 'file' ? props.state.decorations.unusedFiles.get(props.row.path) : undefined
  )
  const active = createMemo(() => props.state.decorations.activePath === props.row.path)
  const dirty = createMemo(() => props.state.decorations.dirtyPaths.has(props.row.path))
  const cut = createMemo(() => props.state.decorations.cutPaths.has(props.row.path))
  const title = () => explorerRowTitle(props.row, problem(), git(), agentChanged(), unused())
  // Folders only carry the problem dot; tinting every ancestor name makes a
  // single bad file read as a broken project.
  const labelTone = () => {
    const rowProblem = problem()
    if (rowProblem && props.row.kind !== 'directory')
      return rowProblem.severity === 1 ? 'var(--salp-danger)' : 'var(--salp-warning)'
    // Agent changes are flagged by the sparkles icon only: the orange accent
    // tint sat between danger and warning and read as an error.
    const rowGit = git()
    if (rowGit) return gitDecorationColor(rowGit.tone)
    if (unused()) return 'var(--salp-text-dimmed)'
    return undefined
  }
  const edit = () =>
    props.state.inlineEdit?.kind === 'rename' && props.state.inlineEdit.key === props.row.key
      ? props.state.inlineEdit
      : null
  return (
    <TreeRow
      label={props.row.name}
      aria-description={title()}
      depth={props.row.depth}
      icon={appearance().icon}
      iconColor={appearance().color}
      directory={props.row.kind === 'directory'}
      expanded={props.row.expanded}
      loading={props.row.loading}
      active={active()}
      selected={props.selected}
      focused={props.focused}
      cut={cut()}
      deleted={git()?.tone === 'deleted'}
      labelTone={labelTone()}
      highlights={props.row.highlights}
      dropTarget={props.dropTarget}
      actions={
        <Show when={!edit()}>
          <Show when={props.actionsReady} fallback={<TreeActionSpacer />}>
            <TreeActionButton
              icon="ellipsis"
              label={`Actions for ${props.row.name}`}
              size="xs"
              variant="ghost"
              onClick={showRowMenu}
            />
          </Show>
        </Show>
      }
      decorations={
        <>
          <Show when={agentChanged()}>
            <Icon
              name="sparkles"
              size={11}
              label="Agent changes to review"
              class="text-[var(--salp-info)]"
            />
          </Show>
          <Show when={unused()}>
            <Icon
              name="circle-dashed"
              size={11}
              label="Unused"
              title="Unused"
              class="text-[var(--salp-text-dimmed)]"
            />
          </Show>
          <Show when={problem()}>
            {entry => (
              <span
                style={{
                  color: entry().severity === 1 ? 'var(--salp-danger)' : 'var(--salp-warning)'
                }}
                aria-label={`${entry().count} ${entry().count === 1 ? 'problem' : 'problems'}`}
              >
                {props.row.kind === 'directory' ? '●' : entry().count}
              </span>
            )}
          </Show>
          <Show when={git()}>
            {entry => (
              <span
                class="w-3 text-center font-mono"
                style={{ color: gitDecorationColor(entry().tone) }}
                aria-label={entry().tooltip}
              >
                {props.row.kind === 'directory' ? '●' : entry().letter}
              </span>
            )}
          </Show>
          <Show when={dirty()}>
            <span
              aria-label="Unsaved changes"
              class="size-1.5 rounded-full bg-[var(--salp-text-highlighted)]"
            />
          </Show>
        </>
      }
    >
      {edit() ? (
        <ExplorerInlineInput
          value={edit()!.value}
          label="Rename"
          selectStem
          pending={edit()!.pending}
          message={
            edit()!.message
              ? { text: edit()!.message!.message, severity: edit()!.message!.severity }
              : null
          }
          onValueChange={value => props.commands.setExplorerInput(value)}
          onCommit={() => props.commands.commitExplorerInput()}
          onCancel={() => props.commands.cancelExplorerInput()}
        />
      ) : undefined}
    </TreeRow>
  )
}

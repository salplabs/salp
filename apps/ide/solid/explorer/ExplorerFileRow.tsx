import { createMemo, Show } from 'solid-js'
import {
  Icon,
  TreeActionButton,
  TreeActionSpacer,
  SidebarInlineInput as ExplorerInlineInput,
  TreeRow
} from '@salpland/ui'
import type { ExplorerEntryRow, ExplorerGitDecoration, ExplorerProblem } from './contracts'
import type { SolidExplorerProps } from './types'
import { showRowMenu } from './explorerMenus'

import { lookupGitDecoration } from '../../app/utils/fileTree'
import { gitDecorationColor } from '../sidebar/decorations'

function explorerRowTitle(
  row: Pick<ExplorerEntryRow, 'path' | 'kind'>,
  { problem, git, agentChanged, unused }: Look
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

type Look = {
  problem: ExplorerProblem | undefined
  git: ExplorerGitDecoration | undefined
  agentChanged: boolean
  unused: string | undefined
  active: boolean
  dirty: boolean
  cut: boolean
}

function readLook(row: ExplorerEntryRow, state: SolidExplorerProps['state']): Look {
  const { path, kind } = row
  const { decorations } = state
  return {
    problem: decorations.problems.get(path),
    git: lookupGitDecoration(decorations.git, path, kind) ?? undefined,
    agentChanged: decorations.agentChangedPaths.has(path),
    unused: kind === 'file' ? decorations.unusedFiles.get(path) : undefined,
    active: decorations.activePath === path,
    dirty: decorations.dirtyPaths.has(path),
    cut: decorations.cutPaths.has(path)
  }
}

const sameLook = (a: Look, b: Look) =>
  a.problem?.count === b.problem?.count &&
  a.problem?.severity === b.problem?.severity &&
  a.git?.tooltip === b.git?.tooltip &&
  a.git?.tone === b.git?.tone &&
  a.agentChanged === b.agentChanged &&
  a.unused === b.unused &&
  a.active === b.active &&
  a.dirty === b.dirty &&
  a.cut === b.cut

function labelTone({ problem, git, unused }: Look, kind: ExplorerEntryRow['kind']) {
  // Folders only carry the problem dot; tinting every ancestor name makes a
  // single bad file read as a broken project.
  if (problem && kind !== 'directory')
    return problem.severity === 1 ? 'var(--salp-danger)' : 'var(--salp-warning)'
  // Agent changes are flagged by the sparkles icon only: the orange accent
  // tint sat between danger and warning and read as an error.
  if (git) return gitDecorationColor(git.tone)
  return unused ? 'var(--salp-text-dimmed)' : undefined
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
  // It follows the file and where its pack is, which change far less than the decorations.
  const icon = createMemo(
    () => props.state.resolveIcon(props.row.path, props.row.kind, props.row.expanded),
    { equals: (a, b) => a.icon === b.icon && a.color === b.color }
  )
  // One memo for everything around the name: publishing decorations changes few rows, and the
  // others end here.
  const look = createMemo(() => readLook(props.row, props.state), { equals: sameLook })
  const marks = createMemo(() => {
    const { agentChanged, unused, problem, git, dirty } = look()
    return agentChanged || unused !== undefined || !!problem || !!git || dirty
  })
  const edit = () =>
    props.state.inlineEdit?.kind === 'rename' && props.state.inlineEdit.key === props.row.key
      ? props.state.inlineEdit
      : null
  return (
    <TreeRow
      label={props.row.name}
      aria-description={explorerRowTitle(props.row, look())}
      depth={props.row.depth}
      icon={icon().icon}
      iconColor={icon().color}
      directory={props.row.kind === 'directory'}
      expanded={props.row.expanded}
      loading={props.row.loading}
      active={look().active}
      selected={props.selected}
      focused={props.focused}
      cut={look().cut}
      deleted={look().git?.tone === 'deleted'}
      labelTone={labelTone(look(), props.row.kind)}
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
        <Show when={marks()}>
          <Show when={look().agentChanged}>
            <Icon
              name="sparkles"
              size={11}
              label="Agent changes to review"
              class="text-[var(--salp-info)]"
            />
          </Show>
          <Show when={look().unused}>
            <Icon
              name="circle-dashed"
              size={11}
              label="Unused"
              title="Unused"
              class="text-[var(--salp-text-dimmed)]"
            />
          </Show>
          <Show when={look().problem}>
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
          <Show when={look().git}>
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
          <Show when={look().dirty}>
            <span
              aria-label="Unsaved changes"
              class="size-1.5 rounded-full bg-[var(--salp-text-highlighted)]"
            />
          </Show>
        </Show>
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

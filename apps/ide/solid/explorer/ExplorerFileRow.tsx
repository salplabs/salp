import { createMemo, Show } from 'solid-js'
import { Icon, TreeActionButton, TreeActionSpacer, TreeRow } from '@salplabs/ui'
import { lookupGitDecoration, type GitDecoration } from '../../app/utils/fileTree'
import type { ProblemPathSummary } from '../../app/utils/problems'
import { shallowEqual } from '../../app/utils/shallowEqual'
import type { Explorer, ExplorerEntryRow } from '../runtime/explorer'
import { NameInput } from './NameInput'
import { showRowMenu } from './showRowMenu'
import { gitDecorationColor } from '../sidebar/decorations'

function explorerRowTitle(
  row: Pick<ExplorerEntryRow, 'path' | 'kind' | 'ignored'>,
  { problem, git, agentChanged, unused }: Look
): string {
  let title = row.path
  if (row.ignored) title += ' • Ignored by .gitignore'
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
  problem: ReturnType<ProblemPathSummary['get']>
  git: GitDecoration | undefined
  agentChanged: boolean
  unused: string | undefined
  dirty: boolean
  cut: boolean
}

type Decorations = ReturnType<Explorer['decorations']>

function readLook(
  { path, kind }: ExplorerEntryRow,
  { problems, git, unused, cut, agentPaths, unsavedPaths }: Decorations
): Look {
  return {
    problem: problems.get(path),
    git: lookupGitDecoration(git, path, kind),
    agentChanged: !!agentPaths[path],
    unused: kind === 'file' ? unused?.get(path) : undefined,
    dirty: !!unsavedPaths[path],
    cut: !!cut?.has(path)
  }
}

const sameLook = (a: Look, b: Look) =>
  a.problem?.count === b.problem?.count &&
  a.problem?.severity === b.problem?.severity &&
  a.git?.tooltip === b.git?.tooltip &&
  a.git?.tone === b.git?.tone &&
  a.agentChanged === b.agentChanged &&
  a.unused === b.unused &&
  a.dirty === b.dirty &&
  a.cut === b.cut

function labelTone({ problem, git, unused }: Look, row: ExplorerEntryRow) {
  // Folders only carry the problem dot; tinting every ancestor name makes a
  // single bad file read as a broken project.
  if (problem && row.kind !== 'directory')
    return problem.severity === 1 ? 'var(--salp-danger)' : 'var(--salp-warning)'
  // Agent changes are flagged by the sparkles icon only: the orange accent
  // tint sat between danger and warning and read as an error.
  if (git) return gitDecorationColor(git.tone)
  return unused || row.ignored ? 'var(--salp-text-dimmed)' : undefined
}

export function ExplorerFileRow(props: {
  explorer: Explorer
  decorations: Decorations
  row: ExplorerEntryRow
  selected: boolean
  focused: boolean
  dropTarget: boolean
  /** Rows show before their hover actions mount. */
  actionsReady: boolean
}) {
  // It follows the file and where its pack is, which change far less than the decorations.
  const icon = createMemo(
    () => {
      const { path, kind, expanded } = props.row
      return props.explorer.resolveIcon(path, kind, expanded)
    },
    { equals: shallowEqual }
  )
  // One memo for everything around the name: publishing decorations changes few rows, and the
  // others end here.
  const look = createMemo(() => readLook(props.row, props.decorations), { equals: sameLook })
  const marks = createMemo(() => {
    const { agentChanged, unused, problem, git, dirty } = look()
    return agentChanged || unused !== undefined || !!problem || !!git || dirty
  })
  // Without a name being typed, a row that shows another file has nothing to do here.
  const renaming = () => {
    const path = props.explorer.input.renaming()
    return path !== null && path === props.row.path
  }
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
      active={!!props.explorer.activePaths[props.row.path]}
      selected={props.selected}
      focused={props.focused}
      cut={look().cut}
      deleted={look().git?.tone === 'deleted'}
      labelTone={labelTone(look(), props.row)}
      highlights={props.row.highlights}
      dropTarget={props.dropTarget}
      actions={
        <Show when={!renaming()}>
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
      {renaming() ? (
        <NameInput
          input={props.explorer.input}
          label="Rename"
          selectStem
          pending={props.explorer.pending()}
        />
      ) : undefined}
    </TreeRow>
  )
}

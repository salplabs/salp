import { Show } from 'solid-js'
import { TreeActionButton, TreeRow } from '@salpland/ui'
import type { ScmRow } from '~/utils/scmRows'
import { baseName, gitDecorationFor, parentPath } from '~/utils/fileTree'
import { gitDecorationColor } from '../sidebar/decorations'
import type { SourceControlPanelCommands, SourceControlPanelSnapshot } from './contracts'

export const scmRowPath = (row: ScmRow) =>
  row.type === 'file' ? row.entry.path.replace(/\/$/, '') : row.type === 'folder' ? row.path : ''

export function ScmChangeRow(props: {
  row: ScmRow
  selected: boolean
  focused: boolean
  state: SourceControlPanelSnapshot
  commands: SourceControlPanelCommands
}) {
  const path = () => scmRowPath(props.row)
  const decoration = () => (props.row.type === 'file' ? gitDecorationFor(props.row.entry) : null)
  const icon = () =>
    props.row.type === 'group'
      ? {
          icon:
            props.row.group === 'merge'
              ? 'git-merge'
              : props.row.group === 'staged'
                ? 'archive'
                : 'file-pen'
        }
      : (props.state.icons[path()] ?? {
          icon: props.row.type === 'folder' || props.row.entry.directory ? 'folder' : 'file'
        })
  return (
    <TreeRow
      label={
        props.row.type === 'file'
          ? `${baseName(path())}${props.row.entry.directory ? '/' : ''}`
          : props.row.label
      }
      description={
        props.row.type === 'file' && props.state.viewMode === 'list'
          ? parentPath(path())
          : undefined
      }
      icon={icon().icon}
      iconColor={icon().color}
      directory={props.row.type !== 'file'}
      depth={props.row.type === 'group' ? 0 : props.state.viewMode === 'tree' ? props.row.depth : 0}
      flat={props.row.type === 'file' && props.state.viewMode === 'list'}
      expanded={props.row.type !== 'file' && props.row.expanded}
      selected={props.selected}
      focused={props.focused}
      deleted={decoration()?.tone === 'deleted'}
      labelTone={decoration() ? gitDecorationColor(decoration()!.tone) : undefined}
      decorations={
        <span
          class="text-3xs"
          style={{
            color: decoration() ? gitDecorationColor(decoration()!.tone) : 'var(--salp-text-muted)'
          }}
        >
          {props.row.type === 'group' ? props.row.count : decoration()?.letter}
        </span>
      }
      actions={
        <>
          <Show
            when={
              props.row.type === 'file' &&
              !props.row.entry.directory &&
              decoration()?.tone !== 'deleted'
            }
          >
            <TreeActionButton
              icon="file-symlink"
              label="Open File"
              onClick={() => props.commands.openFile(props.row.key)}
            />
          </Show>
          <Show when={props.row.group === 'changes'}>
            <TreeActionButton
              icon="undo-2"
              label={
                props.row.type === 'file' && props.row.entry.untracked
                  ? 'Delete Untracked File'
                  : 'Discard Changes…'
              }
              disabled={props.state.busy}
              onClick={() => props.commands.requestDiscard([props.row.key])}
            />
          </Show>
          <TreeActionButton
            icon={props.row.group === 'staged' ? 'minus' : 'plus'}
            label={
              props.row.group === 'staged'
                ? 'Unstage Changes'
                : props.row.group === 'merge'
                  ? 'Mark as Resolved'
                  : 'Stage Changes'
            }
            disabled={props.state.busy}
            onClick={() => props.commands.stage([props.row.key])}
          />
        </>
      }
    />
  )
}

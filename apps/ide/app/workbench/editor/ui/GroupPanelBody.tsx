import { createMemo, Show } from 'solid-js'
import { TreeActionButton } from '@salplabs/ui'
import { FeatureFileList, type FeatureFileListProps } from '~/workbench/tabs/ui/FeatureFileList'
import type { FeatureFileChoice } from '~/workbench/tabs/featureMenuModel'

type GroupPanelBodyProps = {
  members: FeatureFileChoice[]
  candidates: FeatureFileChoice[]
  searchLabel: string
  query: string
  loading: boolean
  icon: FeatureFileListProps['icon']
  editors: FeatureFileListProps['editors']
  canRemove: boolean
  onQueryChange(query: string): void
  onSwitch(member: FeatureFileChoice): void
  onRemove(member: FeatureFileChoice): void
  onAdd(candidate: FeatureFileChoice): void
  /** Context-menu addition with a specific editor. */
  onAddAs(candidate: FeatureFileChoice, editorType?: string): void
  /** Resets list focus and scroll when the panel's content changes. */
  stage: string
  onFocusOpen(candidate: FeatureFileChoice): void
  inputRef(element: HTMLInputElement): void
}

/**
 * One list under one search: the group's files first, then files that can join it.
 * Switching, removing and adding are each one obvious target.
 */
export function GroupPanelBody(props: GroupPanelBodyProps) {
  const removeAction = (item: FeatureFileChoice) => (
    <Show when={props.canRemove && item.member?.tabId}>
      <TreeActionButton
        icon="x"
        size="sm"
        reveal="hover"
        tooltip="Remove from group"
        label={`Remove ${item.label} from group`}
        onClick={event => {
          event.stopPropagation()
          props.onRemove(item)
        }}
      />
    </Show>
  )
  // The search narrows the group's own files too, so one field finds anything.
  const members = createMemo(() => {
    const needle = props.query.trim().toLowerCase()
    return needle
      ? props.members.filter(item =>
          `${item.label} ${item.member?.path ?? ''}`.toLowerCase().includes(needle)
        )
      : props.members
  })
  return (
    <FeatureFileList
      items={props.candidates}
      query={props.query}
      stage={props.stage}
      label={props.searchLabel}
      placeholder="Search or add files…"
      adding
      loading={props.loading}
      icon={props.icon}
      editors={props.editors}
      onQueryChange={props.onQueryChange}
      onSelect={props.onAdd}
      onAdd={(item, editorType) => props.onAddAs(item, editorType)}
      onFocus={props.onFocusOpen}
      inputRef={props.inputRef}
      members={members()}
      memberActions={removeAction}
      onSelectMember={props.onSwitch}
      emptyLabel={props.query.trim() && !members().length ? 'No matching files' : ''}
    />
  )
}

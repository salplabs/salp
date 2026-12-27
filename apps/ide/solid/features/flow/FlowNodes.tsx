import { For, Show, createMemo } from 'solid-js'
import type { FlowSnapshot, FlowCommands } from './contracts'
import { FlowNodeCard } from './FlowNodeCard'
import { FlowGroupCard } from './FlowGroupCard'

/** World-space cards: group cards with their component rows, then free node cards. */
export function FlowNodes(props: {
  state: FlowSnapshot
  commands: FlowCommands
  hoveredGroupId: string | null
  onHoverGroup: (groupId: string | null) => void
}) {
  const views = createMemo(
    () => new Map(props.state.renderedNodeViews.map(view => [view.id, view]))
  )
  // Selecting anything shows its whole chain; the rest of the canvas steps back.
  const focus = createMemo(() => (props.state.focusIds ? new Set(props.state.focusIds) : null))
  const dimmed = (id: string) => Boolean(focus() && !focus()!.has(id))
  return (
    <>
      <For each={props.state.groupViews} keyed={item => item.group.id}>
        {item => (
          <FlowGroupCard
            group={item()}
            views={views()}
            state={props.state}
            commands={props.commands}
            highlighted={props.hoveredGroupId === item().group.id}
            dimmed={dimmed(item().group.id)}
          />
        )}
      </For>
      <For each={props.state.renderedNodeViews} keyed={view => view.id}>
        {view => (
          <Show when={view().node.kind !== 'group' && view().node.kind !== 'component'}>
            <FlowNodeCard
              view={view()}
              state={props.state}
              commands={props.commands}
              hoveredGroupId={props.hoveredGroupId}
              onHoverGroup={props.onHoverGroup}
              dimmed={dimmed(view().id)}
            />
          </Show>
        )}
      </For>
    </>
  )
}

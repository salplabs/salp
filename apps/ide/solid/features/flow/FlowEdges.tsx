import { For, Show } from 'solid-js'
import { GraphWire, GraphWirePreview } from '@salpland/ui'
import type { FlowSnapshot, FlowCommands } from './contracts'

/** Wires in world coordinates; group changes are chips on their cards instead. */
export function FlowEdges(props: { state: FlowSnapshot; commands: FlowCommands }) {
  return (
    <>
      <For each={props.state.renderedEdgeViews} keyed={edge => edge.id}>
        {edge => (
          <GraphWire
            path={edge().path}
            color={edge().color}
            dashed={edge().dashed}
            emphasis={edge().emphasis}
            selected={edge().selected}
            data-flow-edge-id={edge().id}
            ariaLabel={`Select ${edge().edge.label || edge().edge.kind} connection`}
            onSelect={
              edge().selectable ? () => props.commands.call('selectEdgeById', edge().id) : undefined
            }
          />
        )}
      </For>
      <Show when={props.state.connectingPort && props.state.connectionPreviewPath}>
        <GraphWirePreview
          path={props.state.connectionPreviewPath}
          color={props.state.connectingColor}
        />
      </Show>
    </>
  )
}

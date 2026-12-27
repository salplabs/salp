import { GraphPin } from '@salpland/ui'
import type { FlowNodeView, FlowPortView } from '../../../app/features/flow/flowCanvasView'
import type { FlowCommands } from './contracts'

/** A Flow port as a graph pin; connection gestures stay with the canonical controller. */
export function FlowPort(props: {
  view: FlowNodeView
  port: FlowPortView
  commands: FlowCommands
}) {
  return (
    <GraphPin
      side={props.port.side}
      color={props.port.color}
      shape={props.port.shape}
      connected={props.port.connected}
      state={props.port.state}
      ariaLabel={props.port.ariaLabel}
      data-flow-port
      data-flow-port-id={props.port.id}
      data-flow-port-node-id={props.view.id}
      onPointerDown={event => {
        event.stopPropagation()
        props.commands.call('startConnection', event, props.view.node, props.port.id)
      }}
      onPointerUp={event => {
        event.stopPropagation()
        props.commands.call('completeConnection', props.view.node, props.port.id)
      }}
      onClick={event => {
        event.stopPropagation()
        props.commands.call('onPortClick', props.view.node, props.port.id)
      }}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        event.stopPropagation()
        props.commands.call('onPortKeydown', event, props.view.node, props.port.id)
      }}
    />
  )
}

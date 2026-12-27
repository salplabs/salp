import { FLOW_METRICS, FLOW_NODE_WIDTHS } from './flowNodeAnatomy'

export type FlowConnectorSide = 'left' | 'right'

/** Fallback card size for positions created before a node exists. */
export const FLOW_NODE_WIDTH = FLOW_NODE_WIDTHS.response
export const FLOW_NODE_HEIGHT =
  FLOW_METRICS.headerHeight + FLOW_METRICS.bodyPadding * 2 + FLOW_METRICS.rowHeight * 2
/** Pins sit on the card edge; half a pin plus its hit area overhangs each side. */
export const FLOW_PORT_LANE_WIDTH = 16
/** World-space clearance needed to keep the interactive dot inside the canvas. */
export const FLOW_PORT_HITBOX_PADDING = 12
/** Extra left fit margin so input pins are not clipped by the viewport. */
export const FLOW_PORT_LEFT_FIT_MARGIN = 24

/** Inputs enter on the left and outputs leave on the right, so every chain reads left to right. */
export function flowPortSide(
  _nodeKind: string,
  direction: 'input' | 'output',
  _connectionType: string
): FlowConnectorSide {
  return direction === 'output' ? 'right' : 'left'
}

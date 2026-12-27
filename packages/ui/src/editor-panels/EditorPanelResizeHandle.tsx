import { ResizeHandle } from '../resize-handle'
import type { EditorPanelCommands, EditorPanelDescriptor, EditorPanelLayoutState } from './model'

/** Every constrained region uses the same pixel-size and resize-end contract. */
export function EditorPanelResizeHandle(props: {
  panel: EditorPanelDescriptor
  state: EditorPanelLayoutState
  commands: EditorPanelCommands
}) {
  return (
    <ResizeHandle
      orientation={props.panel.placement === 'bottom' ? 'vertical' : 'horizontal'}
      variant="gutter"
      value={props.state.sizes[props.panel.id] ?? props.panel.defaultSize}
      min={props.panel.minSize}
      max={props.panel.maxSize}
      direction={props.panel.placement === 'right' || props.panel.placement === 'bottom' ? -1 : 1}
      label={`Resize ${props.panel.label} panel`}
      onValueChange={value => props.commands.setSize(props.panel.id, value)}
      onResizeEnd={() => props.commands.resizeEnd?.()}
      onDblClick={() => props.commands.resetSize(props.panel.id)}
    />
  )
}

import { createEffect } from 'solid-js'
import { Icon } from '@salpland/ui'
import { useAgentUi } from './AgentContext'
/** Classify only mounted files; canonical icon/catalog resolution remains shared. */
export function AgentFileIcon(props: { path: string }) {
  const ui = useAgentUi()
  createEffect(
    () => ({ owner: ui.state.owner, path: props.path, commands: ui.commands }),
    ({ owner, path, commands }) => {
      commands.requestIcon(owner, path)
    }
  )
  return (
    <Icon
      name={ui.state.icons[props.path]?.icon ?? 'file'}
      size={13}
      style={{ color: ui.state.icons[props.path]?.color }}
    />
  )
}

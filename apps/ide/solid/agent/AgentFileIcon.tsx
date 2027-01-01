import { createMemo } from 'solid-js'
import { Icon } from '@salplabs/ui'
import { useAgent } from './AgentContext'

export function AgentFileIcon(props: { path: string }) {
  const ui = useAgent()
  const icon = createMemo(() => ui.agent.files.icon(props.path))
  return <Icon name={icon()?.icon ?? 'file'} size={13} style={{ color: icon()?.color }} />
}

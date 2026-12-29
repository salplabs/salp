import type { AgentPaneModel } from '../runtime/agent/panes'
import { AgentContext } from './AgentContext'
import { AgentConversation } from './AgentConversation'

export function AgentThreadEditor(props: { model: AgentPaneModel }) {
  return (
    <AgentContext value={props.model.agent}>
      <AgentConversation threadId={props.model.threadId} />
    </AgentContext>
  )
}

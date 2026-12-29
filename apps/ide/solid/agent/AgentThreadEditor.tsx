import type { AgentPaneModel } from './contracts'
import { AgentScope } from './AgentContext'
import { AgentConversation } from './AgentConversation'

export function AgentThreadEditor(props: { model: AgentPaneModel }) {
  return (
    <AgentScope state={props.model.state.agent} commands={props.model.commands}>
      <AgentConversation threadId={props.model.state.threadId} />
    </AgentScope>
  )
}

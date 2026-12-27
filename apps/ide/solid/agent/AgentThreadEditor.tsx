import type { AgentPaneModel } from './contracts'
import { useNativeFeatureModel } from '../editor/useNativeFeatureModel'
import { AgentScope } from './AgentContext'
import { AgentConversation } from './AgentConversation'

export function AgentThreadEditor(props: { model: AgentPaneModel }) {
  const { state, commands } = useNativeFeatureModel(() => props.model)
  return (
    <AgentScope state={state().agent} commands={commands()}>
      <AgentConversation threadId={state().threadId} />
    </AgentScope>
  )
}

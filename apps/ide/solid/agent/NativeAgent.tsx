import type { AgentView } from '../runtime/agent/agentView'
import { AgentContext } from './AgentContext'
import { AgentSummon } from './AgentSummon'

/** `dock` is the status bar slot the activity pill lives in; without one the pill floats bottom-center. */
export function NativeAgent(props: { model: AgentView; dock?: HTMLElement | null }) {
  return (
    <AgentContext value={props.model}>
      <AgentSummon dock={props.dock} />
    </AgentContext>
  )
}

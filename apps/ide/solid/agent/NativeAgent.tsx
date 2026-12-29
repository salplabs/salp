import type { AgentServices } from './contracts'
import { AgentScope } from './AgentContext'
import { AgentSummon } from './AgentSummon'

/** `dock` is the status bar slot the activity pill lives in; without one the pill floats bottom-center. */
export function NativeAgent(props: { model: AgentServices; dock?: HTMLElement | null }) {
  return (
    <AgentScope state={props.model.state} commands={props.model.commands}>
      <AgentSummon dock={props.dock} />
    </AgentScope>
  )
}

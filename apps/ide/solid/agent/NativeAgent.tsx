import type { AgentServices } from './contracts'
import { useNativeFeatureModel } from '../editor/useNativeFeatureModel'
import { AgentScope } from './AgentContext'
import { AgentSummon } from './AgentSummon'

/** `dock` is the status bar slot the activity pill lives in; without one the pill floats bottom-center. */
export function NativeAgent(props: { model: AgentServices; dock?: HTMLElement | null }) {
  const { state, commands } = useNativeFeatureModel(() => props.model)
  return (
    <AgentScope state={state()} commands={commands()}>
      <AgentSummon dock={props.dock} />
    </AgentScope>
  )
}

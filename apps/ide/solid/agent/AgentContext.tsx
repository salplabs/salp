import { createContext, useContext, type ParentProps } from 'solid-js'
import type { AgentAction, AgentCommands, AgentSnapshot } from './contracts'

const AgentContext = createContext<{
  readonly state: AgentSnapshot
  readonly commands: AgentCommands
  run(action: AgentAction): void
}>()
export function AgentScope(props: ParentProps<{ state: AgentSnapshot; commands: AgentCommands }>) {
  const context = {
    get state() {
      return props.state
    },
    get commands() {
      return props.commands
    },
    run(action: AgentAction) {
      void props.commands.dispatch(props.state.owner, action)
    }
  }
  return <AgentContext value={context}>{props.children}</AgentContext>
}
export const useAgentUi = () => useContext(AgentContext)

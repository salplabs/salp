import {
  createContext,
  createEffect,
  createStore,
  reconcile,
  untrack,
  useContext,
  type ParentProps
} from 'solid-js'
import type { AgentAction, AgentCommands, AgentSnapshot } from './contracts'

const AgentContext = createContext<{
  readonly state: AgentSnapshot
  commands: AgentCommands
  run(action: AgentAction): void
}>()
export function AgentScope(props: ParentProps<{ state: AgentSnapshot; commands: AgentCommands }>) {
  // Agent snapshots are serialized presentation data. Preserve keyed thread,
  // message and queue records while publishing only the fields that changed.
  const [state, publish] = createStore(untrack(() => props.state))
  createEffect(
    () => props.state,
    next => publish(draft => reconcile(next, 'id')(draft))
  )
  const context = {
    state,
    get commands() {
      return props.commands
    },
    run(action: AgentAction) {
      void props.commands.dispatch(state.owner, action)
    }
  }
  return <AgentContext value={context}>{props.children}</AgentContext>
}
export const useAgentUi = () => useContext(AgentContext)

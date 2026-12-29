import { createContext, useContext } from 'solid-js'
import type { AgentView } from '../runtime/agent/agentView'

/** The session's agent, for every part of its threads, panel and reviews. */
export const AgentContext = createContext<AgentView>()
export const useAgent = () => useContext(AgentContext)

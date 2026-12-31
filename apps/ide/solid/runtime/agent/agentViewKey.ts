import { createContext } from '@solidjs/signals'
import type { LatePart } from '../../../app/runtime/latePart'
import type { AgentView } from './agentView'

export const AgentViewKey = createContext<LatePart<AgentView> | null>(null, 'agent-view')

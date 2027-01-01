import { createContext } from '@solidjs/signals'
import type { LatePart } from '~/runtime/latePart'
import type { AgentController } from './agentController'

export const AgentControllerKey = createContext<LatePart<AgentController> | null>(
  null,
  'AgentController'
)

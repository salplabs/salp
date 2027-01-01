import type { AgentController } from '../../../app/workbench/agent/useAgentSidebar'

/**
 * Whether the threads, their changes and whether the agent works at all are known, so that a view
 * of them opens in its final shape. The desktop's host takes too long to wait for, but works.
 */
export const agentSettled = ({
  state,
  nativeAgent
}: Pick<AgentController, 'state' | 'nativeAgent'>) =>
  !state.reviewLoading && (nativeAgent || !!state.hostStatus || !!state.hostError)

import type { AgentController } from '../../../app/workbench/agent/agentController'

/**
 * Whether the threads, their changes and whether the agent works at all are known, so that a view
 * of them opens in its final shape. The desktop's host takes too long to wait for, but works.
 */
export const agentSettled = ({
  changes,
  providers: { native, status, error }
}: Pick<AgentController, 'changes' | 'providers'>) =>
  !changes.loading.value && (native || !!status.value || !!error.value)

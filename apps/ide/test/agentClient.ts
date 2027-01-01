import { vi } from 'vite-plus/test'

/** Stands in for `app/workbench/agent/client`, the connection to the agent host. */
export const fetchAgentStatus = vi.fn()
export const streamAgentTurn = vi.fn()
export const warmAgent = vi.fn(async () => {})
export const steerAgentTurn = vi.fn()
export const submitAgentTool = vi.fn()
export const decideAgentPermission = vi.fn()
export const answerAgentInput = vi.fn()
export const signInAgent = vi.fn()
export const openSignInPage = vi.fn()
export const submitSignInCode = vi.fn()
export const fetchAgentLimits = vi.fn(async () => ({}))

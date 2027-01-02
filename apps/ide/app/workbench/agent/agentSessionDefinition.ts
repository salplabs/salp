import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import type { AgentReviewTab, AgentTab } from './agentContracts'

export const agentSessionDefinition: SessionDefinition<AgentTab> = {
  kind: 'agent',
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: emptyActionAdapter
}

/** Agent change review; transient, so it is not restored with the workspace. */
export const agentReviewSessionDefinition: SessionDefinition<AgentReviewTab> = {
  kind: 'agent-review',
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: emptyActionAdapter
}

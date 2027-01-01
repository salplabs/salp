import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import type { IdeAgentReviewTab, IdeAgentTab } from './agentContracts'

export const agentSessionDefinition: SessionDefinition<IdeAgentTab> = {
  kind: 'agent',
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: emptyActionAdapter
}

/** Agent change review; transient, so it is not restored with the workspace. */
export const agentReviewSessionDefinition: SessionDefinition<IdeAgentReviewTab> = {
  kind: 'agent-review',
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: emptyActionAdapter
}

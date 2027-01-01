import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import { createAgentTab, type IdeAgentReviewTab, type IdeAgentTab } from './agentContracts'

export const agentSessionDefinition: SessionDefinition<IdeAgentTab> = {
  kind: 'agent',
  recovery: {
    restoreTab: stored =>
      typeof stored.id === 'string' &&
      stored.id &&
      typeof stored.threadId === 'string' &&
      stored.threadId &&
      typeof stored.title === 'string'
        ? createAgentTab({ id: stored.id, threadId: stored.threadId, title: stored.title })
        : null
  },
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

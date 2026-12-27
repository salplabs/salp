import type {
  EditorActionAdapter,
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import { createAgentTab, type IdeAgentReviewTab, type IdeAgentTab } from './agentContracts'

function createAgentSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'agent' && context.tab.kind !== 'agent-review')
    throw new Error('Agent session factory received another tab kind.')
  return { resources: [] }
}

export const agentEditorDefinition: EditorPaneDefinition = {
  type: 'agent',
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
  createSession: createAgentSession,
  actionAdapter: emptyActionAdapter as EditorActionAdapter<unknown>,
  getProps: context => {
    const tab: IdeAgentTab | null = context.tab.kind === 'agent' ? context.tab : null
    return { threadId: tab?.threadId ?? '' }
  }
}

/** Agent change review; transient, so it is not restored with the workspace. */
export const agentReviewEditorDefinition: EditorPaneDefinition = {
  type: 'agent-review',
  createViewState: () => ({}),
  createSession: createAgentSession,
  actionAdapter: emptyActionAdapter as EditorActionAdapter<unknown>,
  getProps: context => {
    const tab: IdeAgentReviewTab | null = context.tab.kind === 'agent-review' ? context.tab : null
    return { threadId: tab?.threadId ?? '', file: tab?.file ?? '' }
  }
}

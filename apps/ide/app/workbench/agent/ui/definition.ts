import { lazy } from 'solid-js'
import { createAgentTab } from '../agentContracts'
import { defineEditor, editorParts } from '~/workbench/editor/defineEditor'
import { agentReviewSessionDefinition, agentSessionDefinition } from '../agentSessionDefinition'
import { agentPane } from '../panes'

const AgentThreadEditor = lazy(() =>
  import('./AgentThreadEditor').then(m => ({ default: m.AgentThreadEditor }))
)
const AgentReviewEditor = lazy(() =>
  import('./AgentReviewEditor').then(m => ({ default: m.AgentReviewEditor }))
)

export const agentEditor = defineEditor({
  paneLifetime: 'shared',
  kind: 'agent',
  tab: {
    icon: 'i-lucide-bot',
    reuse: 'workspace',
    defaultTitle: 'New thread',
    refresh(tab, incoming) {
      if (incoming.title) tab.title = incoming.title
    },
    keepsFile: false,
    view: ['threadId'],
    restore: ({ id, title }, { threadId }) =>
      typeof threadId === 'string' && threadId && title !== undefined
        ? createAgentTab({ id, threadId, title })
        : null
  },
  parts: editorParts({
    session: agentSessionDefinition,
    createPane: agentPane,
    component: AgentThreadEditor
  })
})

export const agentReviewEditor = defineEditor({
  paneLifetime: 'shared',
  kind: 'agent-review',
  // A review belongs to one window, so it isn't restored.
  tab: {
    icon: 'i-lucide-file-diff',
    reuse: 'workspace',
    refresh(tab, incoming) {
      tab.file = incoming.file
      tab.title = incoming.title
    },
    keepsFile: false,
    view: ['threadId']
  },
  parts: editorParts({
    session: agentReviewSessionDefinition,
    createPane: agentPane,
    component: AgentReviewEditor
  })
})

import { lazy } from 'solid-js'
import { createAgentTab } from '~/workbench/agent/agentContracts'
import { defineEditor, editorParts } from '~/workbench/editor/defineEditor'
import {
  agentReviewSessionDefinition,
  agentSessionDefinition
} from '~/workbench/agent/agentSessionDefinition'
import { agentPane } from '../runtime/agent/panes'

const AgentThreadEditor = lazy(() =>
  import('./AgentThreadEditor').then(m => ({ default: m.AgentThreadEditor }))
)
const AgentReviewEditor = lazy(() =>
  import('./AgentReviewEditor').then(m => ({ default: m.AgentReviewEditor }))
)

export const agentEditor = defineEditor({
  kind: 'agent',
  tab: {
    icon: 'i-lucide-bot',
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
  kind: 'agent-review',
  // A review belongs to one window, so it isn't restored.
  tab: {
    icon: 'i-lucide-file-diff',
    keepsFile: false,
    view: ['threadId']
  },
  parts: editorParts({
    session: agentReviewSessionDefinition,
    createPane: agentPane,
    component: AgentReviewEditor
  })
})

import { lazy } from 'solid-js'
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
  parts: editorParts({
    session: agentSessionDefinition,
    createPane: agentPane,
    component: AgentThreadEditor
  })
})

export const agentReviewEditor = defineEditor({
  kind: 'agent-review',
  parts: editorParts({
    session: agentReviewSessionDefinition,
    createPane: agentPane,
    component: AgentReviewEditor
  })
})

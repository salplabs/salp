import { createMemo, getContext } from '@solidjs/signals'
import type { NativeFeaturePane } from '../../editor/nativePane'
import type { NativePaneAdapterInput } from '../editor/nativePaneInput'
import { AgentViewKey, type AgentView } from './agentView'

export type AgentPaneModel = {
  agent: AgentView
  threadId: string
  /** The reviewed file follows its tab without remounting the pane. */
  file(): string
}

/** A thread's tab or its change review, over the session's one agent. */
const agentPane = (kind: 'agent' | 'agent-review') => (input: NativePaneAdapterInput) => {
  const agent = getContext(AgentViewKey)
  const file = createMemo(() => String(input.props().file ?? ''))
  // The toolbar reads the handle and the context reads the toolbar, so neither may read the context.
  const pane = createMemo((): NativeFeaturePane | null => {
    const tab = input.session()?.tab
    if (!agent || !tab || !('threadId' in tab) || tab.kind !== kind) return null
    return {
      type: 'feature',
      renderer: kind,
      key: input.key(),
      connectionId: Symbol(kind),
      model: { agent, threadId: tab.threadId, file } satisfies AgentPaneModel
    }
  })
  const handle = createMemo(() => (pane() ? {} : null))
  return { pane, handle }
}
export const useAgentPane = agentPane('agent')
export const useAgentReviewPane = agentPane('agent-review')

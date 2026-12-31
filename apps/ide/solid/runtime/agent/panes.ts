import { createEffect, createMemo, getContext } from '@solidjs/signals'
import type { NativePane } from '../../editor/nativePane'
import type { NativePaneAdapterInput } from '../editor/nativePaneInput'
import { agentSettled } from './agentSettled'
import type { AgentView } from './agentView'
import { AgentViewKey } from './agentViewKey'

export type AgentPaneModel = {
  agent: AgentView
  threadId: string
  /** The reviewed file follows its tab without remounting the pane. */
  file(): string
}

/** A thread's tab or its change review, over the session's one agent. */
const agentPane = (kind: 'agent' | 'agent-review') => (input: NativePaneAdapterInput) => {
  const part = getContext(AgentViewKey)
  part?.show()
  createEffect(
    () => part?.(),
    view => {
      if (view && !view.agent.snapshot().hostStatus) void view.run(view.agent.refreshStatus)
    }
  )
  // It opens in its final shape, and stays when it loads its changes again later.
  const settled = createMemo<AgentView | null>(shown => {
    const view = part?.() ?? null
    return view && (shown === view || agentSettled(view.agent)) ? view : null
  })
  const file = createMemo(() => String(input.props().file ?? ''))
  // The toolbar reads the handle and the context reads the toolbar, so neither may read the context.
  const pane = createMemo((): NativePane | null => {
    const agent = settled()
    const tab = input.session()?.tab
    if (!tab || !('threadId' in tab) || tab.kind !== kind) return null
    if (!agent) {
      const message = part?.error()
      return message ? { type: 'error', key: input.key(), message, retry: part?.show } : null
    }
    return {
      type: 'feature',
      renderer: kind,
      key: input.key(),
      connectionId: Symbol(kind),
      model: { agent, threadId: tab.threadId, file } satisfies AgentPaneModel
    }
  })
  const handle = createMemo(() => (pane()?.type === 'feature' ? {} : null))
  return { pane, handle }
}
export const useAgentPane = agentPane('agent')
export const useAgentReviewPane = agentPane('agent-review')

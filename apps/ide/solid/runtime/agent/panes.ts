import { createEffect, createMemo, getContext } from '@solidjs/signals'
import type { IdeAgentReviewTab, IdeAgentTab } from '~/workbench/agent/agentContracts'
import type { PaneContent, SessionPane } from '~/workbench/editor/paneInput'
import { agentSettled } from './agentSettled'
import type { AgentView } from './agentView'
import { AgentViewKey } from './agentViewKey'

export type AgentPaneModel = {
  agent: AgentView
  threadId: string
  /** The reviewed file follows its tab without remounting the pane. */
  file(): string
}

/** The tab of a thread or the review of its changes. All of them show the one agent of the session. */
export function agentPane({
  session: { tab },
  key,
  context,
  connect
}: SessionPane<IdeAgentTab | IdeAgentReviewTab>): PaneContent<AgentPaneModel> {
  const part = getContext(AgentViewKey)
  part?.show()
  createEffect(
    () => part?.(),
    view => {
      if (view && !view.agent.providers.status.now) void view.run(view.agent.providers.refresh)
    }
  )
  // It opens in its final shape, and stays when it loads its changes again later.
  const settled = createMemo<AgentView | null>(shown => {
    const view = part?.() ?? null
    return view && (shown === view || agentSettled(view.agent)) ? view : null
  })
  return {
    isReady() {
      if (settled()) return true
      const message = part?.error()
      return message ? { type: 'error', key, message, retry: part?.show } : false
    },
    open() {
      connect({})
      const file = createMemo(() => {
        const { tab } = context()
        return tab.kind === 'agent-review' ? tab.file : ''
      })
      return { agent: settled()!, threadId: tab.threadId, file }
    }
  }
}

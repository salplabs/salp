import { createEffect, createMemo } from '@solidjs/signals'

import type { AgentController } from '~/workbench/agent/useAgentSidebar'
import { createAgentThreads } from './agentThreads'
import { createExtensions } from './extensions'
import type { PanelDependencies } from './owner'
import { createSearch } from './search'
import { createSourceControl } from './sourceControl'
import { createWorlds } from './worlds'

export type Panels = ReturnType<typeof createPanels>

/** The sidebar's panels. Their models live as long as the session; a sidebar only shows them. */
export function createPanels(
  options: PanelDependencies & {
    agent: AgentController
    visible: () => readonly (string | null)[]
  }
) {
  const agent = createAgentThreads(options)
  const agentSeen = createMemo<boolean>(seen => seen || options.visible().includes('agent'))
  createEffect(agentSeen, seen => {
    if (seen) agent.run(options.agent.refreshStatus)
  })
  return {
    agent,
    search: createSearch(options),
    sourceControl: createSourceControl(options),
    worlds: createWorlds({ ...options, active: () => options.visible().includes('worlds') }),
    extensions: createExtensions(options)
  }
}

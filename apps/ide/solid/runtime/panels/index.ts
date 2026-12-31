import { createEffect, createMemo } from '@solidjs/signals'

import { createLatePart, type LatePart } from '~/runtime/latePart'
import type { AgentController } from '~/workbench/agent/useAgentSidebar'
import { createExtensions } from './extensions'
import type { PanelDependencies } from './owner'
import { createSearch } from './search'
import { createSourceControl } from './sourceControl'

export type Panels = ReturnType<typeof createPanels>

/** The sidebar's panels. Their models live as long as the session; a sidebar only shows them. */
export function createPanels(
  options: PanelDependencies & {
    agent: LatePart<AgentController>
    visible: () => readonly (string | null)[]
  }
) {
  const agent = createLatePart(async () => {
    const [controller, { createAgentThreads }] = await Promise.all([
      options.agent.load(),
      import('./agentThreads')
    ])
    return () => {
      const threads = createAgentThreads({ ...options, agent: controller })
      threads.run(controller.refreshStatus)
      return threads
    }
  })
  const agentSeen = createMemo<boolean>(seen => seen || options.visible().includes('agent'))
  createEffect(agentSeen, seen => {
    if (seen)
      agent
        .load()
        .catch(() => options.toast.add({ title: 'Could not load the agent', color: 'error' }))
  })
  const showsWorlds = () => options.visible().includes('worlds')
  const worlds = createLatePart(async () => {
    const { createWorlds } = await import('./worlds')
    return () => createWorlds({ ...options, active: showsWorlds })
  })
  createEffect(showsWorlds, shows => {
    if (shows)
      worlds
        .load()
        .catch(() => options.toast.add({ title: 'Could not load the worlds', color: 'error' }))
  })
  return {
    agent,
    search: createSearch(options),
    sourceControl: createSourceControl(options),
    worlds,
    extensions: createExtensions(options)
  }
}

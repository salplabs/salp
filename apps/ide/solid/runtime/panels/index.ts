import { createEffect } from '@solidjs/signals'

import { createLatePart, type LatePart } from '~/runtime/latePart'
import type { AgentController } from '~/workbench/agent/agentController'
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
      threads.run(controller.providers.refresh)
      return threads
    }
  })
  const showsAgent = () => options.visible().includes('agent')
  const showsWorlds = () => options.visible().includes('worlds')
  const worlds = createLatePart(async () => {
    const { createWorlds } = await import('./worlds')
    return () => createWorlds({ ...options, active: showsWorlds })
  })
  createEffect(showsAgent, shows => {
    if (shows) agent.show()
  })
  createEffect(showsWorlds, shows => {
    if (shows) worlds.show()
  })
  return {
    agent,
    search: createSearch(options),
    sourceControl: createSourceControl(options),
    worlds,
    extensions: createExtensions(options)
  }
}

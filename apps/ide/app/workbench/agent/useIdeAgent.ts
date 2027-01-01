import { createEffect, createMemo, onCleanup, setContext } from '@solidjs/signals'
import { createLatePart } from '~/runtime/latePart'
import type { SidebarHost } from '~/shared/sidebarHost'
import type { IdeAction } from '~/utils/actions'
import { agentActions, draftTestActions } from './agentActions'
import { AgentControllerKey } from './agentKey'
import type { AgentTabBridge } from './agentSession'
import type { IdeAgentWorkspaceOptions } from './ideAgentWorkspace'

/**
 * The project's agent. Its code loads after the first editor shows; until then there are its
 * commands, which load it when someone uses one.
 */
export function useIdeAgent(options: {
  /** The project shows, so there is time for what the first screen did not need. */
  ready(): boolean
  currentProject(): unknown
  sidebarHost: SidebarHost
  workspace: IdeAgentWorkspaceOptions
  bridge: AgentTabBridge
}) {
  const agent = createLatePart(async () => {
    const [{ createAgentController }, { createIdeAgentWorkspace }] = await Promise.all([
      import('./useAgentSidebar'),
      import('./ideAgentWorkspace')
    ])
    return () => {
      const { sidebarHost, bridge, workspace } = options
      const controller = createAgentController(
        sidebarHost,
        bridge,
        createIdeAgentWorkspace(workspace)
      )
      onCleanup(() => controller.stop())
      return controller
    }
  })
  setContext(AgentControllerKey, agent)
  // A thread that waits for its time goes on by itself, also when nobody looks at the agent.
  createEffect(createMemo(options.ready), ready => {
    if (ready) agent.load().catch(cause => console.error('[salp] The agent did not load', cause))
  })
  const commands = agentActions(agent, options.currentProject)
  const tests = draftTestActions(agent)
  return { agent, actions: createMemo((): IdeAction[] => [...commands, ...tests()]) }
}

import { createEffect, createMemo } from '@solidjs/signals'

import type { AgentController } from '~/workbench/agent/useAgentSidebar'
import type { NativePanelsCommands, NativePanelsSnapshot } from '../../panels/contracts'
import { useAgentPanel } from './agent'
import { useExtensionsPanel } from './extensions'
import { useSearchPanel } from './search'
import { useSourceControlPanel } from './sourceControl'
import { useWorldsPanel } from './worlds'
import type { PanelDependencies } from './owner'

/** Called once inside WorkbenchHost setup; all panels share its existing session. */
export function useWorkbenchPanels(
  options: PanelDependencies & {
    agent: AgentController
    activePanes?: () => readonly (string | null)[]
  }
) {
  const search = useSearchPanel(options)
  const sourceControl = useSourceControlPanel(options)
  const agent = useAgentPanel(options)
  const worlds = useWorldsPanel({
    ...options,
    active: () => options.activePanes?.().includes('worlds') ?? true
  })
  const extensions = useExtensionsPanel(options)
  let agentStarted = false
  createEffect(
    () => options.activePanes?.().includes('agent') ?? true,
    active => {
      if (active && !agentStarted) {
        agentStarted = true

        agent.commands.refresh()
      }
    }
  )
  const commands: NativePanelsCommands = {
    search: search.commands,
    sourceControl: sourceControl.commands,
    agent: agent.commands,
    worlds: worlds.commands,
    extensions: extensions.commands
  }
  const snapshot = createMemo<NativePanelsSnapshot>(() => ({
    search: search.snapshot(),
    sourceControl: sourceControl.snapshot(),
    agent: agent.snapshot(),
    worlds: worlds.snapshot(),
    extensions: extensions.snapshot()
  }))
  return { snapshot, commands }
}

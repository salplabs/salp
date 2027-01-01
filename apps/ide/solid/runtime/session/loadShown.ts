import type { LatePart } from '~/runtime/latePart'
import type { IdeFeatureCatalog } from '~/workbench/editor/ideFeatureCatalog'
import { preloadPanel } from '../../panels/SidebarPanel'
import type { AgentView } from '../agent/agentView'
import type { AgentThreads } from '../panels/agentThreads'
import type { WorkbenchRestorePlan } from './restorePlan'

// Whoever shows a part asks for it again and says when that fails.
const fetch = (part: Promise<unknown> | undefined) => void part?.catch(() => {})

/**
 * Loads the code for everything the saved layout shows while the project is still opening. Hidden
 * parts load when they are opened.
 */
export function loadShown(options: {
  /** What was open in the project that opens by itself; null when the library shows. */
  plan: WorkbenchRestorePlan | null
  panes: readonly (string | null)[]
  contributions: Pick<IdeFeatureCatalog, 'ensure' | 'paneRegistrations'>
  agent: Pick<LatePart<AgentView>, 'load'>
  threads: Pick<LatePart<AgentThreads>, 'load'>
}) {
  const { plan } = options
  if (!plan) return
  for (const pane of options.panes) if (pane) fetch(preloadPanel(pane))
  for (const { editor } of plan.groups) {
    if (!editor) continue
    fetch(options.contributions.ensure(editor as Parameters<IdeFeatureCatalog['ensure']>[0]))
    fetch(options.contributions.paneRegistrations.renderer(editor)?.preload?.())
    if (editor === 'agent' || editor === 'agent-review') fetch(options.agent.load())
  }
  if (options.panes.includes('agent')) fetch(options.threads.load())
}

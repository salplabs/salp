import type { LatePart } from '~/runtime/latePart'
import type { IdeFeatureCatalog } from '~/workbench/editor/ideFeatureCatalog'
import { preloadPanel } from '../../panels/NativePanels'
import type { AgentView } from '../agent/agentView'
import type { AgentThreads } from '../panels/agentThreads'
import { loadRestorePlan } from './restorePlan'

/**
 * Fetches what the saved layout has open while the project still opens, so that each part is there
 * when its place shows. Only what is closed waits.
 */
export function loadShown(options: {
  /** The project that opens by itself; null when the library shows. */
  projectId: string | null
  panes: readonly (string | null)[]
  contributions: Pick<IdeFeatureCatalog, 'ensure' | 'nativeEditors'>
  agent: Pick<LatePart<AgentView>, 'load'>
  threads: Pick<LatePart<AgentThreads>, 'load'>
}) {
  const plan = loadRestorePlan(options.projectId)
  if (!plan) return
  // Whoever shows a part asks for it again and says when that fails.
  const fetch = (part: Promise<unknown> | undefined) => void part?.catch(() => {})
  for (const pane of options.panes) if (pane) fetch(preloadPanel(pane))
  for (const { editor } of plan.groups) {
    if (!editor) continue
    fetch(options.contributions.ensure(editor as Parameters<IdeFeatureCatalog['ensure']>[0]))
    fetch(options.contributions.nativeEditors.renderer(editor)?.preload?.())
    if (editor === 'agent' || editor === 'agent-review') fetch(options.agent.load())
  }
  if (options.panes.includes('agent')) fetch(options.threads.load())
}

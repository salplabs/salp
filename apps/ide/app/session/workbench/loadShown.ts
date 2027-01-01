import type { LatePart } from '~/shared/latePart'
import type { EditorCatalog } from '~/workbench/editor/editorCatalog'
import { preloadPanel } from '~/shell/sidebar/ui/SidebarPanel'
import type { AgentView } from '~/workbench/agent/agentView'
import type { AgentThreads } from '~/workbench/agent/threads/agentThreads'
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
  editors: Pick<EditorCatalog, 'ensure' | 'parts'>
  agent: Pick<LatePart<AgentView>, 'load'>
  threads: Pick<LatePart<AgentThreads>, 'load'>
}) {
  const { plan } = options
  if (!plan) return
  for (const pane of options.panes) if (pane) fetch(preloadPanel(pane))
  for (const { editor } of plan.groups) {
    if (!editor) continue
    fetch(options.editors.ensure(editor))
    fetch(options.editors.parts(editor)?.component?.preload?.())
    if (editor === 'agent' || editor === 'agent-review') fetch(options.agent.load())
  }
  if (options.panes.includes('agent')) fetch(options.threads.load())
}

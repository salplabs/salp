import { createEffect } from '@solidjs/signals'
import type { LatePart } from '~/runtime/latePart'
import type { IdeFeatureCatalog } from '~/workbench/editor/ideFeatureCatalog'
import { preloadPanel } from '../../panels/NativePanels'
import { afterFirstPaint } from '../../utils/afterFirstPaint'
import type { AgentView } from '../agent/agentView'
import type { AgentThreads } from '../panels/agentThreads'
import type { WorkbenchRestorePlan } from './restorePlan'

// Whoever shows a part asks for it again and says when that fails.
const fetch = (part: Promise<unknown> | undefined) => void part?.catch(() => {})

/**
 * Fetches what the saved layout has open while the project still opens, so that each part is there
 * when its place shows. Only what is closed waits.
 */
export function loadShown(options: {
  /** What was open in the project that opens by itself; null when the library shows. */
  plan: WorkbenchRestorePlan | null
  panes: readonly (string | null)[]
  contributions: Pick<IdeFeatureCatalog, 'ensure' | 'nativeEditors'>
  agent: Pick<LatePart<AgentView>, 'load'>
  threads: Pick<LatePart<AgentThreads>, 'load'>
}) {
  const { plan } = options
  if (!plan) return
  for (const pane of options.panes) if (pane) fetch(preloadPanel(pane))
  for (const { editor } of plan.groups) {
    if (!editor) continue
    fetch(options.contributions.ensure(editor as Parameters<IdeFeatureCatalog['ensure']>[0]))
    fetch(options.contributions.nativeEditors.renderer(editor)?.preload?.())
    if (editor === 'agent' || editor === 'agent-review') fetch(options.agent.load())
  }
  if (options.panes.includes('agent')) fetch(options.threads.load())
}

/** Loads what nobody needs yet once the project shows, so that its first use doesn't wait for it. */
export function loadRest(shown: () => boolean, parts: readonly Pick<LatePart<object>, 'load'>[]) {
  createEffect(afterFirstPaint(shown), ready => {
    if (ready) for (const part of parts) fetch(part.load())
  })
}

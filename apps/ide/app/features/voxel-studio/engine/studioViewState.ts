import type { StudioToolId } from './studioTypes'

const TOOLS: readonly StudioToolId[] = [
  'select',
  'pencil',
  'brush',
  'line',
  'shape',
  'fill',
  'extrude',
  'pick'
]

/** Active tool from a pane's persisted view state (shared with action adapters). */
export function studioToolOf(viewState: Record<string, unknown>): StudioToolId {
  const studio = viewState.studio as { tool?: unknown } | undefined
  return TOOLS.includes(studio?.tool as StudioToolId) ? (studio!.tool as StudioToolId) : 'pencil'
}

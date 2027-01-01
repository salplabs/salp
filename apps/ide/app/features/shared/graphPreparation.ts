import { prepareGraph } from '@salplabs/catena'
import { readGraphTheme } from '@salplabs/ui/graph-theme'
import { useEditorGpu } from '~/settings/idePreferences'

let isPrepared = false

/**
 * Gets the GPU and the letters of graphs ready before the first canvas needs them. The modules that
 * show a canvas call this when they load, so it costs nothing for somebody who never opens a graph.
 * Only the first call does anything. It reads the font at once, which the canvas would do next anyway,
 * and does the rest between frames. A canvas works without it too, but its first frame takes longer.
 */
export function prepareGraphs(): void {
  if (isPrepared || typeof document === 'undefined') return
  isPrepared = true
  void prepare().catch(() => undefined)
}

async function prepare(): Promise<void> {
  const { font } = readGraphTheme(document.body, () => ({}))
  await prepareGraph(font, useEditorGpu())
}

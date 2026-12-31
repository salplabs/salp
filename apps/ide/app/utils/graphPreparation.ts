import { prepareGraph } from '@salplabs/catena'
import { readGraphTheme } from '@salplabs/ui/graph-theme'
import { useEditorGpu } from './idePreferences'

let isPrepared = false

/**
 * Has the GPU and the letters of graphs ready before a canvas needs them. The code of a canvas calls
 * it when it loads, so nothing of it runs for somebody who never opens one, and only the first canvas
 * of a page does. Reading the font is work the canvas would do next anyway. The rest happens between
 * frames. A canvas that opens earlier, or after this failed, draws as if nobody had called.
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

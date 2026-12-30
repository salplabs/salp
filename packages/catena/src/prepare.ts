import { prepareGpu } from './gpu/gpuSurface'
import { glyphsOf } from './text'

/**
 * Does what the first graph would have to wait for otherwise, for the font of its theme. To be called
 * when the code of an editor has loaded. A graph that opens before this is done works all the same.
 */
export async function prepareGraph(font: string, usesGpu: boolean): Promise<void> {
  // The first letter has the browser find and read the font.
  glyphsOf(font).glyph('a', 0)
  if (usesGpu) await prepareGpu(font)
}

import { tryGpu } from './fallback'
import type { Background } from './billboards'
import { createGlSurface } from './gl'
import { createBillboardSurface } from './gpu'

/** Has both backends at hand: together they are too small to be worth a second request. */
export async function openBillboardSurface(
  width: number,
  height: number,
  onLost: () => void,
  background?: Background,
  glOnly = false,
  canvas?: HTMLCanvasElement
) {
  const surface =
    !glOnly &&
    (await tryGpu(() => createBillboardSurface(width, height, onLost, background, canvas)))
  return surface || createGlSurface(width, height, onLost, background, canvas)
}

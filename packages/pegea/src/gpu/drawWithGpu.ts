import type { EditorView } from '../view/editorView'
import { connected, connectGpu, type Gpu } from './gpu'
import { GpuSurface } from './gpuSurface'

/** A GPU that fails this soon is broken. One that was fine for longer, for example until the computer slept, is used again. */
const SHORTEST_LIFE_MS = 10_000

const views = new Set<EditorView>()
let gpu: Gpu | null = null
let isWatching = false

/**
 * Has the GPU draw a view from the moment it is ready, and the page whenever it is not. The
 * returned function gives the view back to the page.
 */
export function drawWithGpu(view: EditorView): () => void {
  if (view.nativeSelection) return () => {}
  views.add(view)
  view.onDispose(() => views.delete(view))
  if (gpu) attach(view, gpu)
  // Otherwise the page would draw the first editor before the GPU does.
  else if (connected) start(connected)
  else void connectGpu().then(start)
  return () => {
    if (views.delete(view)) view.setSurface()
  }
}

function start(next: Gpu | null): void {
  // Every view that waited gets here, but the first one starts them all.
  if (!next || next === gpu) return
  gpu = next
  const startedAt = performance.now()
  void next.device.lost.then(() => {
    gpu = null
    for (const view of views) view.setSurface()
    if (performance.now() - startedAt > SHORTEST_LIFE_MS) void connectGpu().then(start)
  })
  watchPage()
  for (const view of views) attach(view, next)
}

function attach(view: EditorView, to: Gpu): void {
  try {
    view.setSurface(new GpuSurface(to))
  } catch (error) {
    views.delete(view)
    view.setSurface()
    console.warn('The page draws this code editor, because the GPU could not.', error)
  }
}

/** The page would redraw itself in all these cases, but a surface has to be told. */
function watchPage(): void {
  if (isWatching) return
  isWatching = true
  const measure = () => {
    for (const view of views) view.measure()
  }
  new MutationObserver(measure).observe(document.documentElement, {
    attributeFilter: ['class', 'style', 'data-theme']
  })
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', measure)
  document.fonts.addEventListener('loadingdone', () => {
    for (const atlas of gpu?.atlases.values() ?? []) atlas.readFont()
    measure()
  })
  // The window moved to a display with other pixels, or the page was zoomed.
  const watchScale = () =>
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener(
      'change',
      () => {
        measure()
        watchScale()
      },
      { once: true }
    )
  watchScale()
}

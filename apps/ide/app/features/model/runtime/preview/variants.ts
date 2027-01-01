import { scenarioFor, type ScenarioValues } from '../../entityScenario'
import { restingTexturePath } from '../../entityStateSources'
import type { PreviewEffects } from './effects'
import type { PreviewOwner } from './owner'
import type { PreviewPlayback } from './playback'
import type { PreviewScene } from './scene'
import type { PreviewSubject } from './subject'
import type { PreviewTextures } from './textures'
import type { PreviewHost } from './types'

/** Draws the entity as it looks under other query values. */
export function createVariantCapture(
  { viewerSession }: PreviewHost,
  {
    subject: { selectedTexture },
    owner: { entityState, textureFiles },
    textures: { resolveTextureUrl },
    scene: { applyTexture },
    effects,
    playback
  }: {
    subject: PreviewSubject
    owner: PreviewOwner
    textures: PreviewTextures
    scene: PreviewScene
    effects: PreviewEffects
    playback: PreviewPlayback
  }
) {
  /**
   * The entity drawn under each of `cells` (query values), as canvases,
   * with the textures each cell's render controllers pick; the scenario,
   * textures and game view are restored afterwards. Needs the game view.
   */
  async function captureVariants(
    cells: readonly ScenarioValues[],
    size = 160,
    current: () => boolean = () => true
  ): Promise<(HTMLCanvasElement | null)[]> {
    const viewer = viewerSession.snapshot()
    const model = viewer?.getModel?.()
    if (!viewer?.openFrameCapture || !model?.setTexture || !entityState() || !cells.length)
      return []
    const capture = await viewer.openFrameCapture(size, size).catch(() => null)
    if (!capture) return []
    const valid = () => viewerSession.snapshot() === viewer && viewer.getModel?.() === model
    if (!current() || !valid()) {
      capture.dispose()
      return []
    }
    const images: (HTMLCanvasElement | null)[] = []
    const now = () => performance.now() / 1000
    try {
      // Each cell restarts the controller without firing Play effects or
      // asking the live host to apply the capture's textures.
      effects.releaseEntityEffects()
      viewer.setEntityRendering?.(true)
      for (const values of cells) {
        if (!current() || !valid()) break
        // Each cell starts the entity over, so no state carries into the next.
        viewer.setEntityState?.(entityState())
        viewer.setEntityScenario?.(scenarioFor(values, now), playback.heldVariables())
        // Long enough for controllers to reach their states and finish the crossfades.
        model.runEntity?.(1)
        const frame = model.animator.getEntityRuntime()?.render(model.bones ?? [])
        const paths = (frame?.textures ?? []).map(reference =>
          restingTexturePath(textureFiles(), reference)
        )
        const resolved = await Promise.all(
          paths.map(path =>
            path ? resolveTextureUrl(path).catch(() => null) : Promise.resolve(null)
          )
        )
        try {
          const urls = resolved.flatMap(entry => (entry?.loadedPath ? [entry.url] : []))
          if (!current() || !valid()) break
          await Promise.all([
            urls[0] ? model.setTexture(urls[0]) : undefined,
            model.setTextureLayers?.(urls.slice(1))
          ])
          if (!current() || !valid()) break
          images.push(capture.frame())
        } finally {
          for (const entry of resolved) entry?.asset?.release()
        }
      }
    } finally {
      capture.dispose()
      if (valid()) {
        playback.applyScenario(viewer)
        const selected = selectedTexture()
        if (selected)
          await applyTexture(selected, viewerSession.generation()).catch(() => undefined)
        if (valid()) playback.applyEntity()
      }
    }
    return images
  }
  return { captureVariants }
}

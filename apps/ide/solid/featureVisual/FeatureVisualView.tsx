/**
 * Any resolved `FeatureVisual`, interactively: a model in Model Studio's
 * viewport (orbit, zoom, its resting pose, from the model feature's
 * `modelView` drawer), and blocks, sprites and structures as the feature
 * drawers draw them (sprites pixelated). Reads go
 * through the layered preview context, so buffers, project files and
 * vanilla show in the game's order; `overrides` put draft files on top.
 */
import { createEffect, createSignal, Show } from 'solid-js'
import type { FeatureVisual } from '@salplabs/ide-runtime/protocol'
import {
  decodeImageBytes,
  imageBytesToPreviewUrl,
  imageDataToPngBytes
} from '../../app/shared/image/imageCodec'
import {
  drawFlatVisual,
  overrideFiles,
  type ThumbnailContext,
  type ThumbnailDrawers
} from '../../app/shared/preview/featureThumbnails'
import { previewRelease } from '../../app/shared/preview/layeredFiles'
import {
  missingGeometries,
  missingTexture,
  type MissingAsset
} from '../../app/shared/preview/missingAssets'
import { MissingAssetsNotice } from '../vanillaPacks/MissingAssetsNotice'
import { classes, ViewportSlot } from '@salplabs/ui'

type FeatureVisualViewProps = {
  /** The layered preview context (Model Studio's). */
  context: ThumbnailContext | null
  /** What to show; else `path`'s visual from the layered index. */
  visual?: FeatureVisual | null
  path?: string | null
  /** Files read instead of their buffer, project or vanilla version. */
  overrides?: Readonly<Record<string, string | Uint8Array>>
  /** The features' drawers (`featureThumbnailDrawers` from the composition). */
  drawers: ThumbnailDrawers
  /** Names the view for assistive technology. */
  label: string
  class?: string
}

type Shown = { missing: readonly MissingAsset[] } & (
  | { type: 'model' }
  | { type: 'image'; url: string; pixelated: boolean }
  | { type: 'none' }
)

/** What keeps a visual that did not draw from being drawn. */
function undrawnAssets(visual: FeatureVisual, unreadable: boolean): MissingAsset[] {
  if (visual.type === 'sprite') return [missingTexture(visual.texturePath, unreadable)]
  if (visual.type === 'block') return [{ kind: 'texture', name: visual.identifier }]
  return []
}

export function FeatureVisualView(props: FeatureVisualViewProps) {
  const [shown, setShown] = createSignal<Shown | null>(null)
  const [canvas, setCanvas] = createSignal<HTMLCanvasElement>()
  const drawers = () => props.drawers

  createEffect(
    () => [props.context, props.visual, props.path, props.overrides, canvas()] as const,
    ([base, given, path, overrides, element]) => {
      if (!base || !element) return
      const context = overrides ? overrideFiles(base, overrides) : base
      let live = true
      const cleanups: Array<() => void> = []
      void (async () => {
        const visual =
          given ??
          (path ? await context.requestFeatureVisual?.(path).catch(() => null) : null) ??
          ({ type: 'none' } as const)
        const next = await show(context, visual, element, cleanups).catch((): Shown => ({
          type: 'none',
          missing: undrawnAssets(visual, true)
        }))
        if (live) setShown(next)
        else for (const cleanup of cleanups) cleanup()
      })()
      return () => {
        live = false
        for (const cleanup of cleanups.splice(0)) cleanup()
      }
    }
  )

  async function show(
    context: ThumbnailContext,
    visual: FeatureVisual,
    element: HTMLCanvasElement,
    cleanups: Array<() => void>
  ): Promise<Shown> {
    const missing = visual.type === 'model' ? missingGeometries(visual.owner) : []
    if (visual.type === 'model') {
      const view = await drawers()
        .modelView?.({ canvas: element, context, owner: visual.owner })
        .catch(() => {
          const geometry = visual.owner.geometries.find(binding => binding.path)
          if (geometry)
            missing.push({ kind: 'geometry', name: geometry.identifier, unreadable: true })
          return null
        })
      if (view) {
        cleanups.push(() => view.dispose())
        return { type: 'model', missing: [...missing, ...view.missing] }
      }
    }
    // Blocks, sprites, structures and models without a viewport, as thumbnails draw them.
    let hasBytes = false
    const image = await drawFlatVisual(visual, {
      context,
      release: visual.type === 'block' ? await previewRelease() : null,
      drawers: drawers(),
      decode: (path, bytes) => {
        hasBytes = true
        return decodeImageBytes(path, bytes)
      },
      encodePng: imageDataToPngBytes,
      blockSize: 256
    })
    if (!image) return { type: 'none', missing: [...missing, ...undrawnAssets(visual, hasBytes)] }
    const url = await imageBytesToPreviewUrl('visual.png', image.png)
    cleanups.push(() => URL.revokeObjectURL(url))
    return { type: 'image', url, pixelated: image.pixelated, missing }
  }

  return (
    <div class={classes('relative overflow-hidden bg-[var(--salp-surface-muted)]', props.class)}>
      <canvas
        ref={setCanvas}
        role="img"
        aria-label={props.label}
        class={classes('absolute inset-0 size-full', shown()?.type !== 'model' && 'opacity-0')}
      />
      <Show
        when={(() => {
          const value = shown()
          return value?.type === 'image' ? value : null
        })()}
      >
        {image => (
          <img
            src={image().url}
            alt=""
            class={classes(
              'absolute inset-0 size-full object-contain',
              image().pixelated && '[image-rendering:pixelated]'
            )}
          />
        )}
      </Show>
      <ViewportSlot position="bottom-center">
        <MissingAssetsNotice missing={shown()?.missing ?? []} />
      </ViewportSlot>
    </div>
  )
}

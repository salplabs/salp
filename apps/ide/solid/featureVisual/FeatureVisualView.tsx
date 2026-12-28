/**
 * Any resolved `FeatureVisual`, interactively: a model in Model Studio's
 * viewport (orbit, zoom, its resting pose, from the model feature's
 * `modelView` drawer), and blocks, sprites and structures as the feature
 * drawers draw them (sprites pixelated). Reads go
 * through the layered preview context, so buffers, project files and
 * vanilla show in the game's order; `overrides` put draft files on top.
 */
import { createEffect, createSignal, Show } from 'solid-js'
import type { FeatureVisual } from '@salpland/ide-runtime/protocol'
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
import { classes } from '@salpland/ui'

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

type Shown =
  | { type: 'model' }
  | { type: 'image'; url: string; pixelated: boolean }
  | { type: 'none' }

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
        const next = await show(context, visual, element, cleanups).catch(
          () => ({ type: 'none' }) as const
        )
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
    if (visual.type === 'model') {
      const view = await drawers().modelView?.({ canvas: element, context, owner: visual.owner })
      if (view) {
        cleanups.push(() => view.dispose())
        return { type: 'model' }
      }
    }
    // Blocks, sprites, structures and models without a viewport, as thumbnails draw them.
    const image = await drawFlatVisual(visual, {
      context,
      release: visual.type === 'block' ? await previewRelease() : null,
      drawers: drawers(),
      decode: decodeImageBytes,
      encodePng: imageDataToPngBytes,
      blockSize: 256
    })
    if (!image) return { type: 'none' }
    const url = await imageBytesToPreviewUrl('visual.png', image.png)
    cleanups.push(() => URL.revokeObjectURL(url))
    return { type: 'image', url, pixelated: image.pixelated }
  }

  return (
    <div
      role="img"
      aria-label={props.label}
      class={classes('relative overflow-hidden bg-[var(--salp-surface-muted)]', props.class)}
    >
      <canvas
        ref={setCanvas}
        class={classes('absolute inset-0 size-full', shown()?.type !== 'model' && 'invisible')}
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
    </div>
  )
}

import { Spinner, ViewportNotice, ViewportSlot } from '@salpland/ui'
import { createMemo, Loading, Show } from 'solid-js'
import { Compare, type Mode, type Side } from './compare'
import type { Files } from './files'
import { changedPixels } from './pixels'

const PICTURE =
  'absolute inset-0 size-full select-none object-contain p-10 [image-rendering:pixelated] sm:p-14'

function canvasOf(width: number, height: number) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return { canvas, context: canvas.getContext('2d', { willReadFrequently: true })! }
}

/** What changed from `old` to `now`, as a picture. */
function difference(old: HTMLImageElement, now: HTMLImageElement) {
  const width = Math.max(old.naturalWidth, now.naturalWidth)
  const height = Math.max(old.naturalHeight, now.naturalHeight)
  const pixels = (image: HTMLImageElement) => {
    const { context } = canvasOf(width, height)
    context.drawImage(image, 0, 0)
    return context.getImageData(0, 0, width, height).data
  }
  const { out, count } = changedPixels(pixels(old), pixels(now))
  const { canvas, context } = canvasOf(width, height)
  context.putImageData(new ImageData(out, width, height), 0, 0)
  const share = Math.round((count / (width * height)) * 1000) / 10
  return {
    url: canvas.toDataURL(),
    text: `${count} of ${width * height} pixels changed (${share}%)`
  }
}

export function TextureCompare(props: {
  files: Files
  looks: Partial<Record<Side, number>>
  sides: readonly Side[]
  mode: Mode
}) {
  const images = createMemo(async () => {
    const loaded = await Promise.all(
      props.sides.map(async side => [side, await props.files.image(props.looks[side]!)] as const)
    )
    return new Map(loaded)
  })
  const changes = createMemo(() => {
    const [old, now] = [images().get('before'), images().get('after')]
    return props.mode === 'pixels' && old && now ? difference(old, now) : undefined
  })
  const size = (side: Side) => {
    const image = images().get(side)!
    return `${image.naturalWidth} × ${image.naturalHeight}`
  }
  return (
    <Loading
      fallback={
        <div class="grid flex-1 place-items-center">
          <Spinner size="lg" label="Loading" />
        </div>
      }
    >
      <Show
        when={changes()}
        fallback={
          <Compare sides={props.sides} mode={props.mode} checkerboard note={size}>
            {side => (
              <img
                src={images().get(side)!.src}
                alt={side === 'before' ? 'Texture before' : 'Texture after'}
                draggable="false"
                class={PICTURE}
              />
            )}
          </Compare>
        }
      >
        {found => (
          <div class="relative min-h-0 flex-1 bg-[var(--salp-surface-muted)]">
            <img src={found().url} alt="Changed pixels" draggable="false" class={PICTURE} />
            <ViewportSlot position="top-start" class="p-1">
              <ViewportNotice>{found().text}</ViewportNotice>
            </ViewportSlot>
          </div>
        )}
      </Show>
    </Loading>
  )
}

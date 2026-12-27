import { createEffect, createMemo, createSignal, onCleanup, onSettled, Show } from 'solid-js'
import { Alert, Badge, Empty, ImageComparison, LoadingState, SegmentedControl } from '@salpland/ui'
import type { GitTextureDiff } from '@salpland/ide-runtime/protocol'
import { imageBytesToPreviewUrl } from '../../../app/shared/image/imageCodec'

type Images = {
  before: string | null
  after: string | null
  loading: boolean
  error: string | null
}
const pending: Images = { before: null, after: null, loading: true, error: null }
const MODES = [
  { value: 'slider', label: 'Slider', icon: 'chevrons-left-right' },
  { value: 'split', label: 'Side by side', icon: 'columns-2' }
] as const
const CHECKERBOARD =
  'bg-[var(--salp-surface)] [background-image:conic-gradient(color-mix(in_oklab,var(--salp-text)_16%,transparent)_25%,transparent_0_50%,color-mix(in_oklab,var(--salp-text)_16%,transparent)_0_75%,transparent_0)] [background-size:16px_16px]'

/** One texture alone over a transparency checkerboard. */
function TextureSide(props: {
  side: 'before' | 'after'
  src: string | null
  onLoad(image: HTMLImageElement): void
}) {
  return (
    <figure class="flex min-w-0 flex-1 flex-col gap-1.5">
      <figcaption class="text-xs text-[var(--salp-text-muted)]">
        {props.side === 'before' ? 'Before' : 'After'}
      </figcaption>
      <div class={`relative min-h-60 flex-1 overflow-hidden rounded-lg ${CHECKERBOARD}`}>
        <Show
          when={props.src}
          fallback={
            <p class="absolute inset-0 flex items-center justify-center text-xs text-[var(--salp-text-muted)]">
              {props.side === 'before' ? 'Not present' : 'Deleted'}
            </p>
          }
        >
          {src => (
            <img
              src={src()}
              alt={`Texture ${props.side} change`}
              draggable="false"
              class="absolute inset-0 size-full object-contain p-4 [image-rendering:pixelated]"
              onLoad={event => props.onLoad(event.currentTarget)}
            />
          )}
        </Show>
      </div>
    </figure>
  )
}

export function TextureComparison(props: { path: string; texture: GitTextureDiff }) {
  const [position, setPosition] = createSignal(50)
  const [mode, setMode] = createSignal<'slider' | 'split'>('slider')
  const [sizes, setSizes] = createSignal<Partial<Record<'before' | 'after', string>>>({})
  const owned = new Set<string>()
  let disposed = false
  const release = (url: string | null) => {
    if (url && owned.delete(url)) URL.revokeObjectURL(url)
  }
  const images = createMemo<Images>(
    async () => {
      const path = props.path,
        texture = props.texture
      let retired = false
      onCleanup(() => {
        retired = true
      })
      const results = await Promise.allSettled(
        [texture.before, texture.after].map(async value =>
          value ? imageBytesToPreviewUrl(path, value) : null
        )
      )
      const urls = results.map(value => (value.status === 'fulfilled' ? value.value : null))
      for (const url of urls) if (url) owned.add(url)
      const failure = results.find(value => value.status === 'rejected')
      if (retired || disposed || failure) {
        for (const url of urls) release(url)
        return {
          before: null,
          after: null,
          loading: false,
          error: failure ? String(failure.reason) : null
        }
      }
      return { before: urls[0] ?? null, after: urls[1] ?? null, loading: false, error: null }
    },
    { loadingValue: pending }
  )
  createEffect(images, value => {
    setSizes({})
    return () => {
      release(value.before)
      release(value.after)
    }
  })
  onSettled(() => () => {
    disposed = true
    for (const url of owned) URL.revokeObjectURL(url)
    owned.clear()
  })
  const loaded = (side: 'before' | 'after', image: HTMLImageElement) =>
    setSizes(value => ({ ...value, [side]: `${image.naturalWidth} × ${image.naturalHeight}` }))
  return (
    <Show
      when={!images().loading}
      fallback={<LoadingState label="Preparing texture preview" variant="fill" />}
    >
      <Show
        when={!images().error}
        fallback={
          <Alert
            title="Texture comparison unavailable"
            description={images().error!}
            tone="danger"
          />
        }
      >
        <div
          class="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3"
          aria-label="Texture comparison"
        >
          <div class="flex items-center gap-2 text-xs">
            <Badge icon="image" label={props.texture.mime.replace('image/', '').toUpperCase()} />
            <span>{sizes().after ?? sizes().before}</span>
            <span class="ms-auto text-[var(--salp-text-muted)]">
              {images().before && images().after
                ? mode() === 'slider'
                  ? `${Math.round(100 - position())}% after`
                  : ''
                : images().after
                  ? 'Added texture'
                  : 'Deleted texture'}
            </span>
            <Show when={images().before && images().after}>
              <SegmentedControl
                label="Comparison mode"
                value={mode()}
                options={MODES}
                onValueChange={setMode}
              />
            </Show>
          </div>
          <Show
            when={images().before || images().after}
            fallback={
              <Empty
                title="No preview available"
                description="Git did not provide image bytes for either side."
              />
            }
          >
            <Show
              when={mode() === 'split' && images().before && images().after}
              fallback={
                <ImageComparison
                  before={images().before}
                  after={images().after}
                  position={position()}
                  onPositionChange={setPosition}
                  onImageLoad={loaded}
                />
              }
            >
              <div class="flex min-h-0 flex-1 flex-wrap gap-3">
                <TextureSide
                  side="before"
                  src={images().before}
                  onLoad={image => loaded('before', image)}
                />
                <TextureSide
                  side="after"
                  src={images().after}
                  onLoad={image => loaded('after', image)}
                />
              </div>
            </Show>
          </Show>
          <div class="flex gap-3 text-xs text-[var(--salp-text-muted)]">
            <Show when={images().before}>
              <span>{`Before: ${sizes().before ?? 'Loading dimensions'}`}</span>
            </Show>
            <Show when={images().after}>
              <span>{`After: ${sizes().after ?? 'Loading dimensions'}`}</span>
            </Show>
          </div>
        </div>
      </Show>
    </Show>
  )
}

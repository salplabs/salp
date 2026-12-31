import { createEffect, createSignal, Show } from 'solid-js'
import { Alert, Empty } from '@salplabs/ui'
import { texturePreviewScale } from '../../../app/workbench/editor/mediaKinds'

export function TextureReadOnlyPreview(props: { path: string; url: string | null }) {
  const [natural, setNatural] = createSignal<{
    width: number
    height: number
    scale: number
  } | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  createEffect(
    () => props.url,
    () => {
      setNatural(null)
      setError(null)
    }
  )
  return (
    <div class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto bg-[var(--salp-surface-elevated)] p-4">
      <Show when={props.url} fallback={<Empty title="Texture preview unavailable" />}>
        {url => (
          <img
            src={url()}
            alt={props.path}
            draggable="false"
            class="max-h-none max-w-none border border-[var(--salp-border)] shadow-sm [image-rendering:pixelated]"
            style={{
              width: natural() ? `${natural()!.width * natural()!.scale}px` : undefined,
              height: natural() ? `${natural()!.height * natural()!.scale}px` : undefined
            }}
            onLoad={event => {
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget
              setError(null)
              setNatural({ width, height, scale: texturePreviewScale(width, height) })
            }}
            onError={() => {
              setNatural(null)
              setError('Could not decode this image preview.')
            }}
          />
        )}
      </Show>
      <Show when={error()}>
        <Alert tone="danger" title={error() ?? ''} description={props.path} class="max-w-sm" />
      </Show>
      <Show when={natural()}>
        {size => (
          <p class="font-mono text-2xs text-[var(--salp-text-muted)]">
            {`${size().width}×${size().height}`}
            <Show when={size().scale > 1}>{` · ${size().scale}×`}</Show>
          </p>
        )}
      </Show>
    </div>
  )
}

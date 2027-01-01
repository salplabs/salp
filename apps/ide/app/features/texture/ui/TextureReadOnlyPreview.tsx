import { createEffect, Show } from 'solid-js'
import { Alert, LoadingState } from '@salplabs/ui'
import type { TextureResource, TextureSetResource } from '../textureEditorResource'
import { texturePreviewScale } from '../../../workbench/editor/mediaKinds'

export function TextureReadOnlyPreview(props: {
  path: string
  texture: TextureResource | TextureSetResource | undefined
}) {
  const image = () => props.texture?.value.value?.imageData
  const error = () => props.texture?.error.value
  return (
    <div class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto bg-[var(--salp-surface-elevated)] p-4">
      <Show when={!image() && !error()}>
        <LoadingState variant="fill" label="Loading texture" />
      </Show>
      <Show when={image()}>{image => <Pixels path={props.path} image={image()} />}</Show>
      <Show when={error()}>
        {error => (
          <Alert
            tone="danger"
            title="Could not show this texture."
            description={error()}
            class="max-w-sm"
          />
        )}
      </Show>
    </div>
  )
}

function Pixels(props: { path: string; image: ImageData }) {
  let canvas!: HTMLCanvasElement
  const scale = () => texturePreviewScale(props.image.width, props.image.height)
  createEffect(
    () => props.image,
    image => canvas.getContext('2d')?.putImageData(image, 0, 0)
  )
  return (
    <>
      <canvas
        ref={canvas}
        role="img"
        aria-label={props.path}
        width={props.image.width}
        height={props.image.height}
        class="max-h-none max-w-none border border-[var(--salp-border)] shadow-sm [image-rendering:pixelated]"
        style={{
          width: `${props.image.width * scale()}px`,
          height: `${props.image.height * scale()}px`
        }}
      />
      <p class="font-mono text-2xs text-[var(--salp-text-muted)]">
        {`${props.image.width}×${props.image.height}`}
        <Show when={scale() > 1}>{` · ${scale()}×`}</Show>
      </p>
    </>
  )
}

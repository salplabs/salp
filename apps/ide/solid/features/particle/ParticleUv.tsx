import { Alert } from '@salplabs/ui'
import { For, Show, untrack } from 'solid-js'
import { createParticleUvController } from '../../../app/features/particle/runtime/createParticleUvController'
import { useParticle } from './ParticleContext'
import { ParticleGroup } from './ParticleFields'

export function ParticleUv() {
  const context = useParticle(),
    c = untrack(() => createParticleUvController(context.studio))
  return (
    <ParticleGroup label={c.mode() === 'animated' ? 'First frame' : 'Region'}>
      <p class="text-2xs text-[var(--salp-text-muted)]">
        {c.regions().expression
          ? 'A formula picks this part of the texture, so it cannot be dragged.'
          : c.mode() === 'animated'
            ? 'Drag over the first frame or click a cell. The other frames follow.'
            : 'Drag over the part to use, or click a cell.'}
      </p>
      <Show when={c.loadError()}>
        <Alert title="Texture preview unavailable" description={c.loadError() ?? ''} />
      </Show>
      <Show when={c.imageUrl()}>
        <div class="flex justify-center rounded bg-[repeating-conic-gradient(#8882_0%_25%,transparent_0%_50%)] bg-[size:16px_16px] p-2">
          <div
            ref={element => {
              c.surfaceRef[1](element)
            }}
            class="relative w-full max-w-64 touch-none select-none outline-none"
            onPointerDown={event => {
              if (!context.readOnly()) c.startDrag(event)
            }}
            onPointerMove={c.moveDrag}
            onPointerUp={() => void c.endDrag()}
            onPointerCancel={c.cancelDrag}
            onLostPointerCapture={c.cancelDrag}
          >
            <img
              src={c.imageUrl() ?? undefined}
              alt="Particle texture"
              class="block h-auto w-full select-none [image-rendering:pixelated]"
              draggable="false"
              onLoad={c.onImageLoad}
            />
            <For each={c.regions().frames}>
              {frame => (
                <div
                  class="pointer-events-none absolute border border-[var(--salp-accent)] bg-[var(--salp-accent)]/15"
                  style={c.rectStyle(frame)}
                />
              )}
            </For>
            <Show when={c.draft()}>
              {draft => (
                <div
                  class="pointer-events-none absolute border-2 border-[var(--salp-warning)]"
                  style={c.rectStyle(draft())}
                />
              )}
            </Show>
          </div>
        </div>
      </Show>
      <p class="font-mono text-3xs text-[var(--salp-text-muted)]">
        {c.imageSize[0]() ? `${c.imageSize[0]()!.join('×')}px` : ''}{' '}
        {c.mode() === 'animated' ? `${c.regions().frames.length} frames` : c.mode()}
      </p>
    </ParticleGroup>
  )
}

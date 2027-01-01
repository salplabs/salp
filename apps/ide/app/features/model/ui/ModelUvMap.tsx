import { For, Show, createEffect, onSettled, untrack } from 'solid-js'
import { type FaceName } from '@salplabs/editor-model'
import { classes } from '@salplabs/ui'
import { runtimeStyle } from '~/workbench/codeEditor/ui/runtimeStyle'
import { type ModelController } from './useModelRuntime'

export const FACE_LABELS: Record<FaceName, string> = {
  north: 'N',
  east: 'E',
  south: 'S',
  west: 'W',
  up: 'Up',
  down: 'Dn'
}
/** The corners of a face box, as the handles that resize it. */
const CORNERS = [
  'left-0 top-0 -translate-x-1/2 -translate-y-1/2',
  'right-0 top-0 translate-x-1/2 -translate-y-1/2',
  'left-0 bottom-0 -translate-x-1/2 translate-y-1/2',
  'right-0 bottom-0 translate-x-1/2 translate-y-1/2'
]

export function ModelUvMap(props: { api: ModelController }) {
  let viewport: HTMLDivElement | undefined
  const api = () => props.api
  const locked = () => api().currentElementLocked()
  // A new texture, or a new texture size, fills the map so its faces are easy to grab.
  createEffect(
    () =>
      [
        api().texturePaths().length > 0,
        api().uvTextureUrl(),
        api().textureWidth(),
        api().textureHeight()
      ] as const,
    () => untrack(() => api().fitUvZoom(viewport))
  )
  onSettled(() => {
    api().setModelTexturePanelRef({ viewportRef: viewport ?? null })
    return () => {
      api().setModelTexturePanelRef(null)
    }
  })
  return (
    <div
      ref={element => {
        viewport = element
      }}
      class="relative h-72 min-h-32 min-w-0 shrink-0 resize-y overflow-auto rounded-md border border-[var(--salp-border)] bg-[var(--salp-surface-muted)]/40"
      onWheel={event => api().onUvWheel(event)}
      onPointerDown={event => api().onUvViewportPointerDown(event)}
      onPointerMove={event => api().onUvViewportPointerMove(event)}
      onPointerUp={event => api().onUvViewportPointerUp(event)}
      onPointerCancel={event => api().onUvViewportPointerUp(event)}
    >
      <div
        role="application"
        aria-label="UV map"
        class="relative bg-[repeating-conic-gradient(#8882_0%_25%,transparent_0%_50%)] bg-[size:16px_16px]"
        style={runtimeStyle(api().uvWorkspaceStyle())}
        onPointerDown={event => api().onUvPointerDown(event)}
        onPointerMove={event => api().onUvPointerMove(event)}
        onPointerUp={event => api().onUvPointerUp(event)}
        onPointerCancel={event => api().onUvPointerUp(event)}
      >
        <Show when={api().uvTextureUrl()}>
          <img
            src={api().uvTextureUrl() ?? undefined}
            alt="Selected texture UV reference"
            draggable="false"
            class="pointer-events-none absolute inset-0 size-full select-none [image-rendering:pixelated]"
            onLoad={event => api().onUvTextureLoad(event)}
          />
        </Show>
        <div
          class="pointer-events-none absolute inset-0"
          style={runtimeStyle(api().uvGridStyle())}
        />
        <For each={api().uvFaceBoxes()}>
          {box => (
            <div
              data-face={box.face}
              class={classes(
                'pointer-events-none absolute flex items-center justify-center overflow-visible text-[9px] leading-none font-medium select-none',
                box.dim
                  ? 'border border-[var(--salp-text-muted)]/40'
                  : box.primary
                    ? 'border-2 border-[var(--salp-accent)] bg-[var(--salp-accent)]/25 text-[var(--salp-accent)]'
                    : box.selected
                      ? 'border-2 border-[var(--salp-accent)]/80 bg-[var(--salp-accent)]/15 text-[var(--salp-accent)]'
                      : 'border border-[var(--salp-accent)]/50 text-[var(--salp-text-muted)]'
              )}
              style={runtimeStyle(box.style)}
            >
              <Show when={!box.dim}>{FACE_LABELS[box.face]}</Show>
              <Show when={box.primary && !box.box && !locked()}>
                <For each={CORNERS}>
                  {corner => (
                    <span
                      class={`absolute size-1.5 rounded-[1px] border border-[var(--salp-accent)] bg-[var(--salp-surface)] ${corner}`}
                    />
                  )}
                </For>
              </Show>
            </div>
          )}
        </For>
      </div>
      <Show when={api().uvTextureError()}>
        <p
          role="status"
          class="pointer-events-none sticky inset-x-2 bottom-2 mx-2 rounded bg-[var(--salp-surface)]/90 px-2 py-1 text-center text-3xs text-[var(--salp-text-muted)]"
        >
          {api().uvTextureError()}
        </p>
      </Show>
    </div>
  )
}

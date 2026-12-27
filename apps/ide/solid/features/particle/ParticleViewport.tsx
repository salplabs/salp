import {
  Alert,
  Button,
  LoadingState,
  TooltipArea,
  ViewportNotice,
  ViewportStatus,
  ViewportToolbar
} from '@salpland/ui'
import type { JSX } from '@solidjs/web'
import { Show } from 'solid-js'
import type { createParticlePreviewPanel } from '../../../app/features/particle/runtime/createParticlePreviewPanel'

type ParticlePreview = ReturnType<typeof createParticlePreviewPanel>
export function ParticleViewport(props: {
  preview: ParticlePreview
  editable?: boolean
  onTexture?(): void
  onDisplay?(key: 'showGrid' | 'showAxes' | 'showEmitterShape', value: boolean): void
  onFrame?(): void
  /** Bottom left: what is picked. */
  selection?: string | null
  /** Bottom right, after the number alive. */
  peak?: number | null
  /** Studio controls at the end of the top bar. */
  toolbar?: JSX.Element
  /** Whether `children` hold a bar at the bottom, which notices then sit above. */
  bottomBar?: boolean
  /** Studio chrome over the stage. */
  children?: JSX.Element
}) {
  const api = props.preview
  const stats = () => {
    const alive = `${api.exposed.getParticlePlaybackState().particleCount} alive`
    return props.peak == null ? alive : `${alive} · peak ${props.peak}`
  }
  const noticeBottom = () => {
    if (props.bottomBar) return '5rem'
    // The selection readout is in the same corner.
    return props.selection ? '2.5rem' : '0.5rem'
  }
  return (
    <div
      class="relative h-full min-h-0 min-w-0 flex-1 overflow-hidden outline-none"
      tabindex="-1"
      aria-label="Particle viewport"
    >
      <div
        ref={element => {
          api.canvasHostRef[1](element)
        }}
        class="absolute inset-0 outline-none [&>canvas]:outline-none"
      />
      <ViewportToolbar
        view={api.cameraView[0]()}
        projection={api.projection[0]()}
        quaternion={api.cameraQuaternion[0]()}
        grid={api.previewSettings().showGrid}
        axes={api.previewSettings().showAxes}
        mirrorX={false}
        toggles={
          props.editable
            ? [
                {
                  id: 'showEmitterShape',
                  label: 'Emitter shape',
                  checked: api.previewSettings().showEmitterShape
                }
              ]
            : []
        }
        onView={api.setCameraView}
        onProjection={api.toggleProjection}
        onFrame={() => (props.onFrame ?? api.frameAll)()}
        onGrid={value => {
          api.setDisplay('showGrid', value)
          props.onDisplay?.('showGrid', value)
        }}
        onAxes={value => {
          api.setDisplay('showAxes', value)
          props.onDisplay?.('showAxes', value)
        }}
        onToggle={(_id, value) => {
          api.setDisplay('showEmitterShape', value)
          props.onDisplay?.('showEmitterShape', value)
        }}
      >
        {props.toolbar}
      </ViewportToolbar>
      <Show when={api.loading[0]()}>
        <div class="pointer-events-none absolute inset-0 grid place-items-center">
          <LoadingState label={api.status[0]() ?? 'Loading particle…'} />
        </div>
      </Show>
      <Show when={api.error[0]()}>
        <Alert
          class="absolute inset-x-3 top-20"
          tone="danger"
          title="Preview needs attention"
          description={api.error[0]() ?? ''}
          actions={
            <Button label="Retry preview" size="xs" onClick={() => void api.exposed.reload()} />
          }
        />
      </Show>
      <Show when={!api.loading[0]() && !api.error[0]() && api.status[0]()}>
        <div
          class="@container pointer-events-none absolute left-2 right-36 z-30 flex"
          style={{ bottom: noticeBottom() }}
        >
          <ViewportNotice
            icon="image-off"
            tone="warning"
            role="status"
            class="max-w-[min(34rem,100%)]"
            actions={
              props.onTexture ? (
                <Button label="Choose texture" size="xs" variant="soft" onClick={props.onTexture} />
              ) : undefined
            }
          >
            <TooltipArea
              content={api.status[0]() ?? ''}
              class="block truncate @lg:whitespace-normal"
            >
              <span class="font-medium">Texture issue</span>
              <span class="hidden text-[var(--salp-text-muted)] @lg:inline">{` · ${api.status[0]()}`}</span>
            </TooltipArea>
          </ViewportNotice>
        </div>
      </Show>
      {props.children}
      <ViewportStatus
        selection={props.selection}
        stats={api.previewSettings().showStats ? stats() : null}
      />
    </div>
  )
}

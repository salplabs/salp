import { createMemo, For } from 'solid-js'
import { Tooltip } from '../overlays/tooltip'
import { ToolbarButton } from '../toolbar'
import { orientationBubbles, type CameraView } from './orientation-model'
import { classes } from '../classes'

export type OrientationGizmoProps = {
  quaternion: readonly [number, number, number, number]
  projection: 'perspective' | 'orthographic'
  mirrorX?: boolean
  supportedViews?: readonly CameraView[]
  onView: (view: CameraView) => void
  onProjection: () => void
  /** Primary-button drags on the well (not on an axis) orbit the camera. */
  onOrbitStart?: (event: PointerEvent) => void
  /** Double-clicking the well returns to the default view. */
  onReset?: () => void
  class?: string
}
/** Real buttons preserve keyboard access and use the same shared hint as other chrome.
 * The light glass well keeps the axes legible over any scene while letting it show through. */
export function OrientationGizmo(props: OrientationGizmoProps) {
  const bubbles = createMemo(() => orientationBubbles(props.quaternion, props.mirrorX ?? true))
  return (
    <div
      role="group"
      aria-label="View orientation"
      data-slot="orientation-gizmo"
      onPointerDown={event => {
        if (
          props.onOrbitStart &&
          event.button === 0 &&
          !(event.target as Element).closest('button')
        )
          props.onOrbitStart(event)
      }}
      onDblClick={event => {
        if (!(event.target as Element).closest('button')) props.onReset?.()
      }}
      class={classes(
        'flex w-20 shrink-0 select-none flex-col items-center gap-0.5 rounded-2xl p-0.5 pointer-events-auto bg-[var(--salp-surface)]/50 ring-1 ring-[var(--salp-border)]/60 backdrop-blur-sm transition-colors hover:bg-[var(--salp-surface)]/80',
        props.onOrbitStart ? 'cursor-grab active:cursor-grabbing' : '',
        props.class ?? ''
      )}
    >
      <div
        data-slot="orientation-axes"
        class="group relative size-[76px] rounded-full transition-colors hover:bg-[var(--salp-surface-elevated)]/70"
      >
        <svg
          class="pointer-events-none absolute inset-0 size-full"
          viewBox="0 0 76 76"
          aria-hidden="true"
        >
          <For each={bubbles().filter(bubble => bubble.positive)}>
            {bubble => (
              <line
                x1="38"
                y1="38"
                x2={bubble.x}
                y2={bubble.y}
                stroke={bubble.color}
                stroke-width="2"
                stroke-linecap="round"
                opacity={bubble.depth < -0.2 ? 0.55 : 1}
              />
            )}
          </For>
        </svg>
        <For each={bubbles()}>
          {bubble => (
            <Tooltip
              content={bubble.hint}
              trigger={attributes => (
                <button
                  {...attributes}
                  type="button"
                  aria-label={bubble.hint}
                  disabled={
                    props.supportedViews !== undefined &&
                    !props.supportedViews.includes(bubble.view)
                  }
                  class="absolute flex cursor-pointer disabled:cursor-default items-center justify-center rounded-full text-3xs font-semibold leading-none transition-[filter] hover:brightness-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                  style={{
                    left: `${bubble.x}px`,
                    top: `${bubble.y}px`,
                    transform: 'translate(-50%, -50%)',
                    width: '24px',
                    height: '24px',
                    background: 'transparent',
                    color: 'white',
                    opacity: bubble.depth < -0.2 ? 0.6 : 1,
                    'z-index': Math.round((bubble.depth + 1) * 10)
                  }}
                  onClick={event => {
                    event.stopPropagation()
                    props.onView(bubble.view)
                  }}
                >
                  <span
                    class="pointer-events-none flex items-center justify-center rounded-full border-[1.5px]"
                    style={{
                      width: bubble.positive ? '16px' : '12px',
                      height: bubble.positive ? '16px' : '12px',
                      'border-color': bubble.color,
                      background: bubble.positive ? bubble.color : 'var(--salp-surface)'
                    }}
                  >
                    {bubble.label}
                  </span>
                </button>
              )}
            />
          )}
        </For>
      </div>
      <ToolbarButton
        label="Toggle camera projection"
        tooltip={`Switch to ${props.projection === 'perspective' ? 'orthographic' : 'perspective'}`}
        shortcuts={['5']}
        icon={props.projection === 'perspective' ? 'box' : 'square'}
        size="xs"
        onClick={props.onProjection}
        class="shrink-0 text-[var(--salp-text-muted)]"
      />
    </div>
  )
}

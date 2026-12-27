import { createMemo, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Menu } from '../overlays/menu'
import { Icon } from '../primitives'
import { ToolbarButton, ToolbarToggleButton } from '../toolbar'
import { OrientationGizmo } from './orientation-gizmo'
import { ViewportBar, ViewportBarDivider } from './viewport-overlay'
import type { CameraView } from './orientation-model'

const VIEWS: ReadonlyArray<{ label: string; value: CameraView; shortcuts: readonly string[] }> = [
  { label: 'Perspective', value: 'perspective', shortcuts: ['0'] },
  { label: 'Front', value: 'front', shortcuts: ['1'] },
  { label: 'Back', value: 'back', shortcuts: ['Alt', '1'] },
  { label: 'Right', value: 'right', shortcuts: ['3'] },
  { label: 'Left', value: 'left', shortcuts: ['Alt', '3'] },
  { label: 'Top', value: 'top', shortcuts: ['7'] },
  { label: 'Bottom', value: 'bottom', shortcuts: ['Alt', '7'] }
]
export type ViewportToolbarProps = {
  view: CameraView
  projection: 'perspective' | 'orthographic'
  quaternion?: readonly [number, number, number, number]
  mirrorX?: boolean
  /** Restricts the camera menu and gizmo to the views this viewport can show. */
  views?: readonly CameraView[]
  grid: boolean
  axes?: boolean
  toggles?: readonly { id: string; label: string; checked: boolean }[]
  onView: (view: CameraView) => void
  onProjection: () => void
  onFrame: () => void
  onFocusSelection?: () => void
  onGrid: (value: boolean) => void
  onAxes?: (value: boolean) => void
  onToggle?: (id: string, value: boolean) => void
  onOrbitStart?: (event: PointerEvent) => void
  /** Viewport-specific controls after the shared camera and display commands, such as navigation settings. */
  children?: JSX.Element
  /** Scene context (dimension, layer…) in its own segment at the end of the bar. */
  context?: JSX.Element
  class?: string
}
/** Common camera/display controls; editors supply only their semantic commands. */
export function ViewportToolbar(props: ViewportToolbarProps) {
  const active = () => (props.view === 'side' ? 'right' : props.view)
  const views = () =>
    props.views ? VIEWS.filter(view => props.views!.includes(view.value)) : VIEWS
  const cameraItems = createMemo(() => [
    views().map(view => ({
      id: view.value,
      label: view.label,
      shortcuts: view.shortcuts,
      checked: active() === view.value,
      onSelect: () => props.onView(view.value)
    }))
  ])
  const displayItems = createMemo(() => [
    [
      { id: 'grid', label: 'Ground grid', checked: props.grid, onCheckedChange: props.onGrid },
      ...(props.axes === undefined
        ? []
        : [
            {
              id: 'axes',
              label: 'Axes',
              checked: props.axes,
              onCheckedChange: (value: boolean) => props.onAxes?.(value)
            }
          ]),
      ...(props.toggles ?? []).map(toggle => ({
        ...toggle,
        onCheckedChange: (value: boolean) => props.onToggle?.(toggle.id, value)
      }))
    ]
  ])
  return (
    <div
      class={`pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between gap-2 p-2 ${props.class ?? ''}`}
    >
      <ViewportBar ariaLabel="Viewport">
        <Menu
          ariaLabel="Camera view"
          groups={cameraItems()}
          renderTrigger={attributes => (
            <button
              {...attributes}
              type="button"
              class="flex h-6 cursor-pointer select-none items-center gap-1 rounded px-1.5 text-[var(--salp-text)] hover:bg-[var(--salp-state-hover)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none"
            >
              <Icon name="video" size="sm" />
              {VIEWS.find(view => view.value === active())?.label}
              <Icon name="chevron-down" size="xs" />
            </button>
          )}
        />
        <ToolbarToggleButton
          label="Orthographic projection"
          tooltip={props.projection === 'perspective' ? 'Orthographic' : 'Perspective'}
          shortcuts={['5']}
          icon={props.projection === 'perspective' ? 'box' : 'square'}
          pressed={props.projection === 'orthographic'}
          onPressedChange={props.onProjection}
          size="xs"
        />
        <ViewportBarDivider />
        <ToolbarButton
          label="Frame all"
          tooltip="Frame all"
          icon="scan"
          shortcuts={['Home']}
          onClick={props.onFrame}
          size="xs"
        />
        <Show when={props.onFocusSelection}>
          <ToolbarButton
            label="Focus selection"
            tooltip="Focus"
            icon="locate-fixed"
            shortcuts={['F']}
            onClick={() => props.onFocusSelection?.()}
            size="xs"
          />
        </Show>
        <Menu
          ariaLabel="Display options"
          groups={displayItems()}
          renderTrigger={attributes => (
            <ToolbarButton
              {...attributes}
              label="Display options"
              tooltip="Display"
              icon="eye"
              size="xs"
            />
          )}
        />
        {props.children}
        {/* The accessor reuses the tested element; reading `props.context` again would build it twice. */}
        <Show when={props.context}>
          {context => (
            <>
              <ViewportBarDivider />
              {/* A segmented control fills its row; in its own box it only asks for the width it needs. */}
              <div class="min-w-0">{context()}</div>
            </>
          )}
        </Show>
      </ViewportBar>
      <Show when={props.quaternion}>
        {quaternion => (
          <OrientationGizmo
            quaternion={quaternion()}
            projection={props.projection}
            mirrorX={props.mirrorX}
            supportedViews={props.views}
            onView={props.onView}
            onProjection={props.onProjection}
            onOrbitStart={props.onOrbitStart}
            onReset={() => props.onView('perspective')}
          />
        )}
      </Show>
    </div>
  )
}

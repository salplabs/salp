import { createMemo, createSignal, For } from 'solid-js'
import {
  Checkbox,
  Popover,
  NumberScrubField,
  SegmentedControl,
  ToolbarButton,
  ViewportToolbar,
  type CameraView
} from '@salpland/ui'
import type { JSX } from '@solidjs/web'
import type { SpatialRuntime } from './useSpatialRuntime'

const STUDIO_VIEWS: readonly CameraView[] = ['perspective', 'front', 'right', 'top']

/** The shared camera bar; the studio adds fly navigation settings and its scene context. */
export function StudioNavigation(props: { runtime: SpatialRuntime; context?: JSX.Element }) {
  const s = props.runtime.studio
  const quaternion = createMemo<readonly [number, number, number, number]>(() => {
    const y = s.orientation[0]().yaw / 2,
      p = s.orientation[0]().pitch / 2
    return [
      Math.sin(p) * Math.cos(y),
      Math.cos(p) * Math.sin(y),
      -Math.sin(p) * Math.sin(y),
      Math.cos(p) * Math.cos(y)
    ]
  })
  return (
    <ViewportToolbar
      view={s.view[0]()}
      projection={s.view[0]() === 'perspective' ? 'perspective' : 'orthographic'}
      quaternion={quaternion()}
      mirrorX={false}
      views={STUDIO_VIEWS}
      grid={s.persisted.grid}
      onView={view => {
        if (view === 'top' || view === 'front' || view === 'perspective') s.setView(view)
        else if (view === 'right' || view === 'side') s.setView('side')
      }}
      onProjection={() => s.setView(s.view[0]() === 'perspective' ? 'front' : 'perspective')}
      onFrame={() => s.frameAll()}
      onFocusSelection={() => s.frameSelection()}
      onGrid={value => {
        s.updatePersisted(draft => {
          draft.grid = value
        })
      }}
      onOrbitStart={event => s.beginNavDrag('orbit', event)}
      context={props.context}
    >
      <NavigationSettings runtime={props.runtime} />
    </ViewportToolbar>
  )
}

function NavigationSettings(props: { runtime: SpatialRuntime }) {
  const s = props.runtime.studio
  const [settings, setSettings] = createSignal(false)
  return (
    <Popover
      open={settings()}
      onOpenChange={setSettings}
      title="Navigation"
      placement="bottom-start"
      renderTrigger={attributes => (
        <ToolbarButton
          {...attributes}
          label="Navigation settings"
          tooltip="Navigation"
          icon="mouse"
          size="xs"
        />
      )}
    >
      <div class="w-64 space-y-3 text-xs">
        <NumberScrubField
          label="Fly speed"
          description="Blocks per second with WASD. The mouse wheel adjusts it while flying."
          size="sm"
          value={Math.round(s.speed[0]())}
          min={1}
          max={256}
          onValueChange={value => s.setSpeed(value)}
        />
        <NumberScrubField
          label="Sensitivity"
          size="sm"
          value={s.navPrefs.sensitivity}
          min={0.25}
          max={3}
          step={0.05}
          onValueChange={value =>
            s.updateNavigationPrefs(draft => {
              draft.sensitivity = value
            })
          }
        />
        <div class="space-y-1">
          <p class="font-medium text-[var(--salp-text-muted)]">Input device</p>
          <SegmentedControl
            label="Input device"
            value={s.navPrefs.device}
            options={[
              { value: 'auto', label: 'Detect' },
              { value: 'wheel', label: 'Mouse' },
              { value: 'touch', label: 'Trackpad' }
            ]}
            onValueChange={device => {
              s.updateNavigationPrefs(draft => {
                draft.device = device
              })
            }}
          />
        </div>
        <div class="space-y-1">
          <p class="font-medium text-[var(--salp-text-muted)]">Trackpad scroll</p>
          <SegmentedControl
            label="Trackpad scroll"
            value={s.navPrefs.touchScroll}
            options={(['orbit', 'pan', 'zoom'] as const).map(value => ({
              value,
              label: value.charAt(0).toUpperCase() + value.slice(1)
            }))}
            onValueChange={mode => {
              s.updateNavigationPrefs(draft => {
                draft.touchScroll = mode
              })
            }}
          />
        </div>
        <div class="flex flex-col gap-1.5">
          <For
            each={
              [
                ['invertOrbit', 'Invert orbit'],
                ['smooth', 'Smooth navigation']
              ] as const
            }
          >
            {entry => (
              <Checkbox
                label={entry[1]}
                size="sm"
                checked={s.navPrefs[entry[0]]}
                onCheckedChange={value => {
                  s.updateNavigationPrefs(draft => {
                    draft[entry[0]] = value
                  })
                }}
              />
            )}
          </For>
        </div>
      </div>
    </Popover>
  )
}

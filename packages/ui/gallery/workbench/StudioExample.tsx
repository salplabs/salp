import { createSignal } from 'solid-js'
import {
  Card,
  InspectorSection,
  SegmentedControl,
  ToggleButton,
  VectorField,
  ViewportToolbar,
  type CameraView
} from '@salpland/ui'

export function StudioExample() {
  const [view, setView] = createSignal<CameraView>('perspective'),
    [projection, setProjection] = createSignal<'perspective' | 'orthographic'>('perspective')
  const [grid, setGrid] = createSignal(true),
    [axes, setAxes] = createSignal(true),
    [position, setPosition] = createSignal([0, 8, 0]),
    [mode, setMode] = createSignal<'move' | 'rotate' | 'scale'>('move')
  const [last, setLast] = createSignal('Ready')
  return (
    <Card
      class="col-span-full"
      title="Studio foundations"
      description="Shared viewport camera controls, orientation, compact inspector groups and scrub-enabled vectors for model, animation and spatial editors."
    >
      <div class="grid min-h-72 overflow-hidden rounded-lg border border-[var(--salp-border)] md:grid-cols-[1fr_18rem]">
        <div
          role="region"
          aria-label="Studio viewport"
          tabindex={0}
          class="relative min-h-72 bg-[var(--salp-surface-muted)]"
        >
          <ViewportToolbar
            view={view()}
            projection={projection()}
            quaternion={[0, 0, 0, 1]}
            grid={grid()}
            axes={axes()}
            onView={setView}
            onProjection={() =>
              setProjection(value => (value === 'perspective' ? 'orthographic' : 'perspective'))
            }
            onFrame={() => setLast('Framed all')}
            onFocusSelection={() => setLast('Focused selection')}
            onGrid={setGrid}
            onAxes={setAxes}
          />
          <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 text-xs text-[var(--salp-text-muted)]">
            <span>
              {view()} · {projection()}
            </span>
            <span>
              {grid() ? 'Grid enabled' : 'Grid hidden'} · {axes() ? 'Axes enabled' : 'Axes hidden'}
            </span>
            <span role="status">{last()}</span>
          </div>
        </div>
        <div class="border-l border-[var(--salp-divider-color)]">
          <InspectorSection label="Transform" icon="move-3d">
            <SegmentedControl
              label="Transform tool"
              value={mode()}
              options={[
                { value: 'move', label: 'Move' },
                { value: 'rotate', label: 'Rotate' },
                { value: 'scale', label: 'Scale' }
              ]}
              onValueChange={setMode}
            />
            <VectorField
              label="Position"
              value={position()}
              onValueChange={setPosition}
              step={0.1}
              onGestureStart={() => setLast('Adjusting position')}
              onGestureEnd={cancelled =>
                setLast(cancelled ? 'Position restored' : 'Position committed')
              }
            />
          </InspectorSection>
          <InspectorSection
            label="Display"
            description="The same fields keep their geometry and focus across editors."
          >
            <ToggleButton icon="grid-2x2" pressed={grid()} onPressedChange={setGrid} size="sm">
              Grid
            </ToggleButton>
          </InspectorSection>
        </div>
      </div>
    </Card>
  )
}

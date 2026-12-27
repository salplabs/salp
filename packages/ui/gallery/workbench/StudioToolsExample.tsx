import { createSignal } from 'solid-js'
import {
  Button,
  Card,
  Input,
  IssueList,
  OrientationGizmo,
  OutlineNav,
  PanelHeading,
  PropertyRow,
  TransportControls,
  ViewportBar,
  ViewportBarDivider,
  ViewportBarLabel,
  ViewportNotice,
  ViewportSlot,
  ViewportStatus,
  ViewportToolRail
} from '@salpland/ui'

export function StudioToolsExample() {
  const [section, setSection] = createSignal<string | null>('bones')
  const [playing, setPlaying] = createSignal(false)
  const [loop, setLoop] = createSignal(true)
  const [name, setName] = createSignal('head')
  const [tool, setTool] = createSignal<string | null>('move')
  const [projection, setProjection] = createSignal<'perspective' | 'orthographic'>('perspective')
  return (
    <Card
      class="col-span-full"
      title="Inspector & viewport tools"
      description="Outline navigation, property rows, playback, problem lists and the shared viewport chrome."
    >
      <div class="grid gap-5 lg:grid-cols-[13rem_minmax(0,1fr)_minmax(0,1fr)]">
        <OutlineNav
          ariaLabel="Model outline"
          value={section()}
          onValueChange={setSection}
          groups={[
            {
              id: 'model',
              label: 'Model',
              items: [
                { id: 'bones', label: 'Bones', icon: 'bone', count: 14 },
                { id: 'cubes', label: 'Cubes', icon: 'box', count: 38 },
                {
                  id: 'locators',
                  label: 'Locators',
                  icon: 'crosshair',
                  count: 2,
                  countTone: 'warning'
                }
              ]
            },
            {
              id: 'animation',
              label: 'Animation',
              items: [
                { id: 'idle', label: 'idle', icon: 'play', description: '2.0s loop' },
                {
                  id: 'walk',
                  label: 'walk',
                  icon: 'play',
                  invalid: true,
                  description: 'Missing bone'
                }
              ]
            }
          ]}
        />
        <div class="min-w-0 space-y-3">
          <PanelHeading
            icon="bone"
            eyebrow="Bone"
            title={name()}
            description="Pivot and rotation for the selected bone."
            actions={<Button size="xs" variant="ghost" icon="copy" aria-label="Copy bone" />}
          />
          <PropertyRow label="Name" for="studio-bone-name">
            <Input
              id="studio-bone-name"
              size="xs"
              class="w-full"
              value={name()}
              onValueChange={setName}
            />
          </PropertyRow>
          <PropertyRow label="Parent">
            <span class="text-xs text-[var(--salp-text-muted)]">body</span>
          </PropertyRow>
          <div class="flex items-center justify-between rounded-lg border border-[var(--salp-border)] px-2 py-1.5">
            <TransportControls
              subject="animation"
              playing={playing()}
              onTogglePlay={() => setPlaying(value => !value)}
              onStop={() => setPlaying(false)}
              loop={loop()}
              onLoopChange={setLoop}
            />
            <span class="text-xs tabular-nums text-[var(--salp-text-muted)]">0.42s / 2.00s</span>
          </div>
        </div>
        <IssueList
          ariaLabel="Model problems"
          items={[
            {
              id: 'missing',
              severity: 'error',
              message: 'walk references bone “tail”',
              location: 'animations/fox.json',
              actionLabel: 'Fix',
              actionIcon: 'wand-sparkles',
              onAction: () => {}
            },
            {
              id: 'texture',
              severity: 'warning',
              message: 'Texture is not a power of two',
              location: 'textures/fox.png'
            },
            { id: 'format', severity: 'info', message: 'Format version 1.12 can be upgraded' }
          ]}
        />
      </div>
      <div class="relative mt-5 h-72 overflow-hidden rounded-xl border border-[var(--salp-border)] bg-[var(--salp-graph-canvas)] [background-image:linear-gradient(var(--salp-graph-grid)_1px,transparent_1px),linear-gradient(90deg,var(--salp-graph-grid)_1px,transparent_1px)] [background-size:24px_24px]">
        <ViewportSlot position="top-start">
          <ViewportBar ariaLabel="View options" role="group">
            <ViewportBarLabel icon="box">fox.geo.json</ViewportBarLabel>
            <ViewportBarDivider />
            <span class="px-1 text-[var(--salp-text-muted)]">Perspective</span>
          </ViewportBar>
        </ViewportSlot>
        <ViewportSlot position="top-end">
          <OrientationGizmo
            quaternion={[0.2, 0.35, 0.05, 0.91]}
            projection={projection()}
            onView={() => {}}
            onProjection={() =>
              setProjection(value => (value === 'perspective' ? 'orthographic' : 'perspective'))
            }
          />
        </ViewportSlot>
        <ViewportToolRail
          ariaLabel="Model tools"
          value={tool()}
          onValueChange={setTool}
          tools={[
            { id: 'select', label: 'Select', icon: 'mouse-pointer-2', shortcut: 'v' },
            { id: 'move', label: 'Move', icon: 'move', shortcut: 'g' },
            { id: 'rotate', label: 'Rotate', icon: 'rotate-3d', shortcut: 'r' },
            { id: 'scale', label: 'Scale', icon: 'scaling', shortcut: 's' }
          ]}
        />
        <ViewportSlot position="bottom-center">
          <ViewportNotice icon="info">Drag a gizmo handle · hold Shift to snap</ViewportNotice>
        </ViewportSlot>
        <ViewportStatus hover="head › cube 2" selection="head" stats="38 cubes · 14 bones" />
      </div>
    </Card>
  )
}

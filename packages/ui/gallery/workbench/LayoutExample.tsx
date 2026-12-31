import { createSignal } from 'solid-js'
import {
  Card,
  Collapsible,
  EmptyState,
  Panel,
  ResizeHandle,
  Select,
  Skeleton,
  Tabs,
  type PanelTabActiveSurface
} from '@salplabs/ui'
import { useWorkbenchModel } from './model'
import { EditorChromeExample } from './EditorChromeExample'

export function LayoutExample() {
  const { tab, setTab, expanded, setExpanded } = useWorkbenchModel()
  const [sidebar, setSidebar] = createSignal(160)
  const [activeSurface, setActiveSurface] = createSignal<PanelTabActiveSurface>('neutral')
  return (
    <>
      <EditorChromeExample />
      <Card title="Panels & composition" description="A place for every part of your workspace.">
        <div class="salp-gallery-stack flex min-w-0 flex-col gap-[1.125rem]">
          <p class="text-xs text-[var(--salp-text-muted)]">Segmented tabs</p>
          <Tabs
            value={tab()}
            onValueChange={setTab}
            ariaLabel="Editor modes"
            items={[
              {
                id: 'overview',
                label: 'Overview',
                content: () => (
                  <p class="salp-gallery-note text-xs leading-5 text-[var(--salp-text-muted)]">
                    A shared layout keeps every editor familiar.
                  </p>
                )
              },
              {
                id: 'source',
                label: 'Source',
                content: () => (
                  <code class="salp-gallery-note text-xs leading-5 text-[var(--salp-text-muted)]">
                    minecraft:forest_expansion
                  </code>
                )
              },
              { id: 'disabled', label: 'Preview', disabled: true, content: () => null }
            ]}
          />
          <Select
            label="Panel tab active surface"
            size="sm"
            value={activeSurface()}
            onValueChange={value => {
              if (value === 'neutral' || value === 'surface') setActiveSurface(value)
            }}
            options={[
              { value: 'neutral', label: 'Neutral elevated surface' },
              { value: 'surface', label: 'Theme surface (white in light mode)' }
            ]}
          />
          <Tabs
            variant="panel"
            activeSurface={activeSurface()}
            value={tab()}
            onValueChange={setTab}
            ariaLabel="Panel modes"
            items={[
              {
                id: 'overview',
                label: 'Overview',
                content: () => (
                  <p class="text-xs text-[var(--salp-text-muted)]">
                    A primary indicator marks the active panel; its surface is configurable.
                  </p>
                )
              },
              {
                id: 'source',
                label: 'Source',
                content: () => <code>minecraft:forest_expansion</code>
              }
            ]}
          />
          <div class="salp-gallery-resizable h-48 overflow-hidden rounded-lg border border-[var(--salp-border)]">
            <div class="flex h-full">
              <div class="shrink-0 overflow-hidden" style={{ width: `${sidebar()}px` }}>
                <Panel title="Explorer" description="Project resources">
                  <div class="salp-gallery-stack flex min-w-0 flex-col gap-[1.125rem] p-3">
                    <Skeleton class="h-2 w-4/5" />
                    <Skeleton class="h-2 w-3/5" />
                    <Skeleton class="h-2 w-[70%]" />
                  </div>
                </Panel>
              </div>
              <ResizeHandle
                label="Resize example sidebar"
                value={sidebar()}
                min={100}
                max={240}
                onValueChange={setSidebar}
              />
              <div class="min-w-0 flex-1 overflow-hidden">
                <Panel title="Editor">
                  <EmptyState
                    title="A little room to create"
                    description="Open a resource to get started."
                  />
                </Panel>
              </div>
            </div>
          </div>
          <Collapsible label="Workspace details" open={expanded()} onOpenChange={setExpanded}>
            <p>Resize with the pointer or focus the gutter and use the arrow keys.</p>
          </Collapsible>
        </div>
      </Card>
    </>
  )
}

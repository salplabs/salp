import { createSignal, For } from 'solid-js'
import {
  Badge,
  Card,
  FileView,
  HighlightText,
  MinecraftText,
  SidebarEmptyState,
  SidebarFilterInput,
  SidebarMediaRow,
  SortableItem,
  SortableList,
  type FileViewEntry
} from '@salpland/ui'

const ENTRIES: FileViewEntry[] = [
  { path: 'entities', name: 'entities', kind: 'directory' },
  { path: 'entities/firefly.json', name: 'firefly.json', kind: 'file' },
  { path: 'entities/fox.json', name: 'fox.json', kind: 'file' },
  { path: 'textures', name: 'textures', kind: 'directory' },
  { path: 'textures/firefly.png', name: 'firefly.png', kind: 'file' },
  { path: 'manifest.json', name: 'manifest.json', kind: 'file' }
]
const WORLDS = [
  { title: 'Castle Builders', subtitle: 'Creative · edited today', icon: 'castle' },
  { title: 'Weather Systems', subtitle: 'Survival · 3 packs', icon: 'cloud-sun' },
  { title: 'Redstone Lab', subtitle: 'Creative · 12 MB', icon: 'cpu' }
]

export function CollectionsExample() {
  const [query, setQuery] = createSignal('')
  const [selection, setSelection] = createSignal<string[]>(['entities/firefly.json'])
  const [layers, setLayers] = createSignal(['Base', 'Shading', 'Highlights', 'Outline', 'Glow'])
  const [layer, setLayer] = createSignal<string | null>('Base')
  const worlds = () =>
    WORLDS.filter(world => world.title.toLowerCase().includes(query().toLowerCase()))
  return (
    <Card
      title="Files, media rows & text"
      description="Sidebar collections with filtering, a lightweight file view and Minecraft-formatted text."
    >
      <div class="grid gap-5 sm:grid-cols-2">
        <div class="min-w-0 space-y-2">
          <p class="text-xs text-[var(--salp-text-muted)]">Filtered media rows</p>
          <SidebarFilterInput
            label="Filter worlds"
            placeholder="Filter worlds"
            value={query()}
            onValueChange={setQuery}
          />
          <div class="space-y-px">
            <For
              each={worlds()}
              fallback={<SidebarEmptyState icon="search-x" title="No matching worlds" />}
            >
              {world => (
                <div class="h-11">
                  <SidebarMediaRow
                    title={world.title}
                    subtitle={world.subtitle}
                    icon={world.icon}
                    selected={world.title === 'Castle Builders'}
                    badges={
                      world.title === 'Castle Builders' ? (
                        <Badge size="xs" tone="primary" label="Active" />
                      ) : undefined
                    }
                  />
                </div>
              )}
            </For>
          </div>
          <p class="text-xs text-[var(--salp-text-muted)]">
            Match highlight: <HighlightText text="Weather Systems" query={query() || 'sys'} />
          </p>
        </div>
        <div class="flex min-h-64 min-w-0 flex-col gap-2">
          <p class="text-xs text-[var(--salp-text-muted)]">File view</p>
          <div class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-[var(--salp-border)]">
            <FileView
              label="Pack files"
              entries={ENTRIES}
              selection={selection()}
              onSelectionChange={setSelection}
            />
          </div>
        </div>
        <div class="min-w-0 space-y-2 sm:col-span-2">
          <p class="text-xs text-[var(--salp-text-muted)]">
            Sortable list · drag, or Space then arrows
          </p>
          <SortableList
            ariaLabel="Layers"
            orientation="horizontal"
            class="flex gap-1.5 overflow-x-auto py-1"
            value={layers()}
            onValueChange={setLayers}
            selected={layer()}
            onSelectedChange={setLayer}
          >
            {key => (
              <SortableItem
                value={key}
                class="shrink-0 cursor-grab touch-none select-none rounded-md border border-[var(--salp-border)] px-3 py-1.5 text-xs outline-none focus-visible:shadow-[0_0_0_2px_var(--salp-focus-outline)] data-[selected]:bg-[var(--salp-state-selected)] data-[grabbed]:z-10 data-[grabbed]:shadow-[0_0_0_2px_var(--salp-info)] data-[dragging]:cursor-grabbing data-[dragging]:[transform:translate(var(--drag-x,0),var(--drag-y,0))]"
              >
                {key}
              </SortableItem>
            )}
          </SortableList>
        </div>
        <div class="rounded-lg bg-[#1e1e1f] px-3 py-2 font-mono text-xs sm:col-span-2">
          <MinecraftText
            base="#ffffff"
            text="§6§lSalp§r §7built §a3 packs§7 in §b1.2s §8— §c1 warning"
          />
        </div>
      </div>
    </Card>
  )
}

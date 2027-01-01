import { createMemo, createSignal, createUniqueId, For, Loading, Show } from 'solid-js'
import {
  CardGrid,
  Empty,
  Icon,
  Input,
  MediaCard,
  TabList,
  TabsRoot,
  TabTrigger,
  classes
} from '@salplabs/ui'
import type { WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import {
  blockKey,
  shortBlockName,
  type StudioBlock
} from '../../../app/features/voxel-studio/engine/studioTypes'
import type { BlockIconCache } from '../../../app/features/voxel-studio/engine/blockIcons'
import { STARTER_BLOCKS } from '../../../app/features/voxel-studio/engine/studioState'
import { readableName } from '@salplabs/json-source'

function fallbackColor(name: string) {
  let hash = 2166136261
  for (const char of name) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
  return `#${((hash & 0xffffff) | 0x404040).toString(16).padStart(6, '0')}`
}
/**
 * A block's isometric thumbnail, rendered when the icon mounts: a virtual
 * CardGrid mounts only rows near the viewport, and the icon cache bounds
 * how many render at once.
 */
export function BlockIcon(props: {
  block: StudioBlock
  icons: BlockIconCache
  size?: number
  revision?: number
}) {
  const image = createMemo<string | null>(
    async () => {
      void props.revision
      return props.icons.icon(props.block, 64).catch(() => null)
    },
    { loadingValue: null }
  )
  const fallback = () => (
    <span
      class="flex size-[70%] items-center justify-center rounded-sm text-4xs font-medium uppercase text-white/90 shadow-inner"
      style={{ background: fallbackColor(props.block.name) }}
    >
      {shortBlockName(props.block.name).slice(0, 3)}
    </span>
  )
  return (
    <span
      class="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: `${props.size ?? 40}px`, height: `${props.size ?? 40}px` }}
    >
      <Loading fallback={fallback()}>
        <Show when={image()} fallback={fallback()}>
          {src => (
            <img
              src={src()}
              alt=""
              draggable="false"
              class="size-full select-none [image-rendering:pixelated]"
            />
          )}
        </Show>
      </Loading>
    </span>
  )
}
const CATEGORIES = [
  { id: 'all', label: 'All', test: () => true },
  {
    id: 'building',
    label: 'Building',
    test: (name: string) =>
      /(stone|brick|planks|concrete|terracotta|glass|log|wood|slab|stairs|wall|fence|deepslate|tuff|quartz|prismarine|sandstone|copper|blackstone|basalt|purpur|tiles|pillar|smooth|polished|chiseled|cut_|block$)/.test(
        name
      )
  },
  {
    id: 'nature',
    label: 'Nature',
    test: (name: string) =>
      /(dirt|grass|sand|gravel|clay|leaves|log|flower|sapling|tulip|orchid|poppy|dandelion|ore|moss|snow|ice|water|lava|mushroom|coral|kelp|vine|bamboo|cactus|netherrack|end_stone|mycelium|podzol|fern|roots|azalea|dripstone|calcite|amethyst)/.test(
        name
      )
  },
  {
    id: 'color',
    label: 'Colors',
    test: (name: string) =>
      /^(white|orange|magenta|light_blue|yellow|lime|pink|gray|light_gray|silver|cyan|purple|blue|brown|green|red|black)_/.test(
        name
      )
  },
  {
    id: 'functional',
    label: 'Functional',
    test: (name: string) =>
      /(table|furnace|chest|barrel|anvil|bed$|door|trapdoor|lantern|torch|campfire|ladder|sign|banner|lectern|loom|smoker|grindstone|bell|cauldron|composter|beehive|shulker|enchanting|brewing|crafter|jigsaw|jukebox|noteblock|shelf|bookshelf)/.test(
        name
      )
  },
  {
    id: 'redstone',
    label: 'Redstone',
    test: (name: string) =>
      /(redstone|piston|observer|dispenser|dropper|repeater|comparator|lever|button|pressure_plate|tripwire|target|daylight|rail|tnt|hopper|sculk_sensor)/.test(
        name
      )
  },
  {
    id: 'custom',
    label: 'Custom',
    test: (_name: string, namespace: string) => namespace !== 'minecraft'
  }
]
type BlockBrowserProps = {
  library: WorldBlockLibrary | null
  used: StudioBlock[]
  recent: StudioBlock[]
  active: StudioBlock | null
  icons: BlockIconCache
  iconRevision?: number
  usedLabel: string
  onChoose(block: StudioBlock): void
}

/** The blocks with the objects they had in `before`, so that a card stays as long as its block does. */
function keepKnown(blocks: readonly StudioBlock[], before: readonly StudioBlock[] = []) {
  const known = new Map(before.map(block => [blockKey(block), block]))
  return blocks.map(block => known.get(blockKey(block)) ?? block)
}

/** A grid of blocks with one tab stop; arrows move between them. A shelf is short and small. */
function BlockGrid(props: {
  label: string
  blocks: readonly StudioBlock[]
  browser: BlockBrowserProps
  shelf?: boolean
}) {
  const items = createMemo<StudioBlock[]>(before => keepKnown(props.blocks, before))
  const media = (block: StudioBlock, size: number, frame = 'size-full') => (
    <span
      class={classes('grid place-items-center rounded-md bg-[var(--salp-surface-muted)]', frame)}
      aria-hidden="true"
    >
      <BlockIcon
        block={block}
        icons={props.browser.icons}
        revision={props.browser.iconRevision}
        size={size}
      />
    </span>
  )
  return (
    <CardGrid
      items={items()}
      itemKey={blockKey}
      itemDescription={block => block.name}
      itemHint={block => block.name}
      currentKey={props.browser.active && blockKey(props.browser.active)}
      ariaLabel={props.label}
      virtual={!props.shelf}
      minCardWidth={props.shelf ? 52 : 84}
      cardTextHeight={props.shelf ? 38 : 62}
      onActivate={block => props.browser.onChoose(block)}
    >
      {block =>
        props.shelf ? (
          <>
            {media(block, 32, 'aspect-square w-full')}
            <span class="truncate text-center text-3xs leading-tight text-[var(--salp-text-muted)]">
              {readableName(block.name)}
            </span>
          </>
        ) : (
          <MediaCard media={media(block, 40)} title={readableName(block.name)} />
        )
      }
    </CardGrid>
  )
}

function BlockShelf(props: {
  label: string
  blocks: readonly StudioBlock[]
  browser: BlockBrowserProps
}) {
  return (
    <Show when={props.blocks.length}>
      <section>
        <h4 class="mb-1 text-2xs text-[var(--salp-text-muted)]">{props.label}</h4>
        <BlockGrid label={props.label} blocks={props.blocks} browser={props.browser} shelf />
      </section>
    </Show>
  )
}

export function BlockBrowser(props: BlockBrowserProps) {
  const id = createUniqueId()
  const [query, setQuery] = createSignal(''),
    [category, setCategory] = createSignal('all')
  const catalog = createMemo(() => {
    const found = new Map<string, StudioBlock>()
    for (const block of [
      ...props.used,
      ...STARTER_BLOCKS,
      // Jigsaw pieces need it even while no vanilla packs list every block.
      { ...STARTER_BLOCKS[0]!, name: 'minecraft:jigsaw' },
      ...Object.values(props.library?.blocks ?? {})
        .map(entry => ({ name: entry.identifier, states: {}, version: STARTER_BLOCKS[0]!.version }))
        .sort((a, b) => a.name.localeCompare(b.name))
    ])
      if (!found.has(blockKey(block)) && !block.name.endsWith(':air'))
        found.set(blockKey(block), block)
    return [...found.values()]
  })
  const filtered = createMemo(() => {
    const needle = query().trim().toLowerCase().replace(/\s+/g, '_'),
      test = CATEGORIES.find(entry => entry.id === category())!.test
    const rank = (name: string) => {
      const local = name.split(':').pop()!
      return !needle || local === needle
        ? 0
        : local.startsWith(needle)
          ? 1
          : local.split('_').some(part => part.startsWith(needle))
            ? 2
            : 3
    }
    return catalog()
      .filter(block => {
        const [ns, local] = block.name.includes(':')
          ? block.name.split(':')
          : ['minecraft', block.name]
        return (
          test(local!, ns!) &&
          (!needle ||
            block.name.toLowerCase().includes(needle) ||
            local!.replace(/_/g, '').includes(needle.replace(/_/g, '')))
        )
      })
      .sort((a, b) => rank(a.name) - rank(b.name))
  })
  return (
    <TabsRoot value={category()} onValueChange={setCategory} class="flex min-h-0 flex-1 flex-col">
      <div class="space-y-2 border-b border-[var(--salp-divider-color)] p-2">
        <Input
          value={query()}
          onValueChange={setQuery}
          leading={<Icon name="search" />}
          placeholder="Search blocks…"
          ariaLabel="Search blocks"
          size="sm"
        />
        <TabList ariaLabel="Inventory categories" variant="panel" class="flex-wrap">
          <For each={CATEGORIES}>
            {entry => (
              <TabTrigger
                value={entry.id}
                id={`inventory-${id}-${entry.id}`}
                controlsId={`inventory-${id}-blocks`}
              >
                {entry.label}
              </TabTrigger>
            )}
          </For>
        </TabList>
      </div>
      <div
        role="tabpanel"
        id={`inventory-${id}-blocks`}
        aria-labelledby={`inventory-${id}-${category()}`}
        class="min-h-0 flex-1 space-y-3 overflow-y-auto p-2"
      >
        <Show when={!query().trim() && category() === 'all'}>
          <BlockShelf label="Recent" blocks={props.recent} browser={props} />
          <BlockShelf label={props.usedLabel} blocks={props.used.slice(0, 48)} browser={props} />
        </Show>
        <Show
          when={filtered().length}
          fallback={<Empty title={props.library ? 'No blocks match' : 'Loading blocks'} />}
        >
          <BlockGrid
            browser={props}
            label={CATEGORIES.find(entry => entry.id === category())!.label + ' blocks'}
            blocks={filtered()}
          />
        </Show>
      </div>
    </TabsRoot>
  )
}

import { createSignal } from 'solid-js'
import {
  Badge,
  Card,
  CardGrid,
  MediaCard,
  MediaThumb,
  OutlineNav,
  ToggleGroup,
  ToolbarToggleButton
} from '@salplabs/ui'

type Creature = { id: string; name: string; versions: number; icon: string }

const icons = ['bug', 'bird', 'cat', 'dog', 'fish', 'rabbit', 'squirrel', 'turtle']
const creatures: Creature[] = Array.from({ length: 2400 }, (_, index) => ({
  id: `example:creature_${index}`,
  name: `Creature ${index + 1}`,
  versions: index % 7 === 0 ? 3 : 1,
  icon: icons[index % icons.length]!
}))

/** A virtual card collection with one tab stop, beside a compact icon rail. */
export function CardGridExample() {
  const [layout, setLayout] = createSignal<'grid' | 'list'>('grid')
  const [chosen, setChosen] = createSignal('Nothing chosen yet')
  const [kind, setKind] = createSignal('mobs')
  return (
    <Card
      class="col-span-full"
      title="Card grid"
      description="2,400 cards, rows mounted as they scroll in. Arrows, Home/End and Page Up/Down move; Enter chooses."
    >
      <div class="@container flex h-96 min-h-0 overflow-hidden rounded-lg border border-[var(--salp-divider-color)]">
        <OutlineNav
          compact
          class="w-12 shrink-0 border-e border-[var(--salp-divider-color)] p-1.5"
          ariaLabel="Kinds"
          value={kind()}
          onValueChange={setKind}
          groups={[
            {
              id: 'kinds',
              label: 'Kinds',
              items: [
                { id: 'mobs', label: 'Mobs', icon: 'cat' },
                { id: 'blocks', label: 'Blocks', icon: 'box' },
                { id: 'items', label: 'Items', icon: 'sword' }
              ]
            }
          ]}
        />
        <div class="flex min-w-0 flex-1 flex-col">
          <div class="flex items-center gap-2 border-b border-[var(--salp-divider-color)] px-3 py-1.5">
            <span class="min-w-0 flex-1 truncate text-xs text-[var(--salp-text-muted)]">
              {chosen()}
            </span>
            <ToggleGroup ariaLabel="Layout" density="compact">
              <ToolbarToggleButton
                icon="layout-grid"
                label="Grid"
                size="sm"
                pressed={layout() === 'grid'}
                onPressedChange={() => setLayout('grid')}
              />
              <ToolbarToggleButton
                icon="list"
                label="List"
                size="sm"
                pressed={layout() === 'list'}
                onPressedChange={() => setLayout('list')}
              />
            </ToggleGroup>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto p-3">
            <CardGrid
              items={creatures}
              itemKey={creature => creature.id}
              itemDescription={creature => `entities/${creature.id.slice(8)}.json`}
              layout={layout()}
              ariaLabel="Creatures"
              virtual
              onActivate={creature => setChosen(`Chose ${creature.name}`)}
            >
              {(creature, state) => (
                <MediaCard
                  layout={state.layout}
                  media={<MediaThumb icon={creature.icon} class="size-full" />}
                  title={creature.name}
                  subtitle={creature.id}
                  badges={
                    creature.versions > 1 ? (
                      <Badge size="xs" variant="soft" leadingIcon="layers">
                        {`${creature.versions} versions`}
                      </Badge>
                    ) : undefined
                  }
                  detail="entities"
                />
              )}
            </CardGrid>
          </div>
        </div>
      </div>
    </Card>
  )
}

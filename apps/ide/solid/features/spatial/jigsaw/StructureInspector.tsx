import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { Menu, SegmentedControl, Select, ToolbarButton } from '@salpland/ui'
import { STRUCTURE_ROOT } from '../../../../app/features/structure/jigsaw/jigsawEdits'
import {
  locationFields,
  LOCATION_PRESETS,
  matchLocation
} from '../../../../app/features/structure/jigsaw/jigsawSetup'
import {
  biomeSummary,
  parseBiomeFilter,
  writeBiomeFilter,
  type BiomeGroup
} from '../../../../app/features/structure/jigsaw/biomeFilters'
import {
  aliasNames,
  parseAliases,
  writeAliases,
  type AliasEntry
} from '../../../../app/features/structure/jigsaw/poolAliases'
import { shortIdentifier } from '../../../../app/features/structure/jigsaw/jigsawModel'
import { BiomeFilterEditor, biomeMenu } from './BiomeFilterEditor'
import { PoolAliasEditor } from './PoolAliasEditor'
import {
  JigsawNote,
  JigsawNumber,
  JigsawRow,
  JigsawSection,
  JigsawSelect,
  PoolField
} from './JigsawFields'
import { jsonField, numberValue, objectValue, type InspectorScope } from './inspectorModel'
import { useJigsawJson } from './useJigsawJson'

const ANCHORS = [
  { label: 'Absolute Y', value: 'absolute' },
  { label: 'Above bottom', value: 'above_bottom' },
  { label: 'Below top', value: 'below_top' },
  { label: 'From sea level', value: 'from_sea' }
]
const STEPS = [
  'surface_structures',
  'underground_structures',
  'strongholds',
  'raw_generation',
  'lakes',
  'local_modifications',
  'underground_ores',
  'underground_decoration',
  'fluid_springs',
  'vegetal_decoration',
  'top_layer_modification'
].map(value => ({ label: value.replace(/_/g, ' '), value }))
const TERRAINS = [
  { label: 'None', value: 'none', description: 'Pieces are placed as they are.' },
  {
    label: 'Bury',
    value: 'bury',
    description: 'Terrain covers the structure, like trail ruins.'
  },
  {
    label: 'Beard thin',
    value: 'beard_thin',
    description: 'Terrain rises under the pieces, like villages.'
  },
  {
    label: 'Beard box',
    value: 'beard_box',
    description: 'Clears space around the structure and adds ground below, like ancient cities.'
  },
  {
    label: 'Encapsulate',
    value: 'encapsulate',
    description: 'Terrain seals the pieces in, like trial chambers.'
  }
]
/** One end of a start height: where it is measured from, and by how much. */
type HeightEnd = { kind: string; value: number }
function heightEnd(value: unknown): HeightEnd {
  const anchor = objectValue(value)
  const kind = ANCHORS.find(item => anchor && item.value in anchor)?.value ?? 'absolute'
  return { kind, value: numberValue(anchor?.[kind], 0) }
}
export function StructureInspector(props: { scope: InspectorScope }) {
  const scope = untrack(() => props.scope),
    e = scope.editor
  const raw = useJigsawJson(scope)
  const field = (...path: string[]) => jsonField(raw(), STRUCTURE_ROOT, ...path)
  const structure = () => e.structure()!
  const [addingAlias, setAddingAlias] = createSignal(false)
  const distance = createMemo(() => {
    const value = field('max_distance_from_center'),
      object = objectValue(value)
    return {
      horizontal: numberValue(typeof value === 'number' ? value : object?.horizontal, 80),
      vertical: typeof object?.vertical === 'number' ? object.vertical : null
    }
  })
  /** One height, or the two a random one is drawn between. */
  const height = createMemo(() => {
    const value = objectValue(field('start_height'))
    const range = value?.type === 'uniform' ? objectValue(value.value) : null
    return range ? [heightEnd(range.min), heightEnd(range.max)] : [heightEnd(value?.value)]
  })
  const location = createMemo(() =>
    matchLocation(objectValue(objectValue(raw())?.[STRUCTURE_ROOT]))
  )
  const padding = createMemo(() => {
    const value = field('dimensional_padding'),
      object = objectValue(value)
    const side = (name: string) =>
      numberValue(typeof value === 'number' ? value : object?.[name], 0)
    return { top: side('top'), bottom: side('bottom') }
  })
  const biomes = createMemo(() => parseBiomeFilter(field('biome_filters')))
  const aliases = createMemo(() => parseAliases(field('pool_aliases')))
  const update = (path: string[], value: unknown, label: string) =>
    scope.write(() => e.updateStructure(path, value, label))
  const setDistance = (change: { horizontal?: number; vertical?: number | null }) => {
    const horizontal = Math.max(1, Math.min(128, change.horizontal ?? distance().horizontal))
    const vertical = change.vertical === undefined ? distance().vertical : change.vertical
    update(
      ['max_distance_from_center'],
      vertical === null ? horizontal : { horizontal, vertical },
      'max distance'
    )
  }
  const setHeight = (ends: readonly HeightEnd[]) => {
    const [first, last] = ends.map(end => ({ [end.kind]: end.value }))
    update(
      ['start_height'],
      last
        ? { type: 'uniform', value: { min: first, max: last } }
        : { type: 'constant', value: first },
      'start height'
    )
  }
  const setHeightEnd = (index: number, change: Partial<HeightEnd>) =>
    setHeight(height().map((end, at) => (at === index ? { ...end, ...change } : end)))
  const setBiomes = (next: BiomeGroup) =>
    update(['biome_filters'], writeBiomeFilter(next), 'biome filter')
  const setAliases = (next: readonly AliasEntry[]) =>
    update(['pool_aliases'], writeAliases(next), 'pool aliases')
  return (
    <>
      <JigsawSection
        scope={scope}
        label="Assembly"
        icon="puzzle"
        meta={`${shortIdentifier(structure().startPool) || 'No start pool'}, ${structure().maxDepth} deep`}
      >
        <PoolField
          scope={scope}
          label="Start pool"
          description="The first piece is drawn from this pool."
          value={structure().startPool}
          disabled={e.busy[0]()}
          onPick={value => {
            if (value) update(['start_pool'], value, 'start pool')
          }}
        />
        <JigsawSelect
          label="Start connector"
          description="Optionally line up the structure on this connector of the start piece."
          placeholder="Piece origin"
          clearable
          value={structure().startJigsawName ?? null}
          options={(e.model()?.offeredNames(structure().startPool) ?? []).map(value => ({
            label: value,
            value
          }))}
          disabled={e.busy[0]()}
          onValueChange={value =>
            update(['start_jigsaw_name'], value || undefined, 'start connector')
          }
        />
        <JigsawNumber
          label="Max depth"
          value={structure().maxDepth}
          min={1}
          max={20}
          description="How many pieces away from the start piece generation may go."
          disabled={e.busy[0]()}
          onCommit={value => {
            if (value !== null) update(['max_depth'], value, 'max depth')
          }}
        />
        <JigsawNumber
          label="Max distance"
          value={distance().horizontal}
          min={1}
          max={128}
          description="Blocks from the start to each side, up to 128."
          disabled={e.busy[0]()}
          onCommit={value => {
            if (value !== null) setDistance({ horizontal: value })
          }}
        />
        <JigsawNumber
          label="Up and down"
          value={distance().vertical}
          placeholder="No limit"
          disabled={e.busy[0]()}
          onCommit={value => setDistance({ vertical: value })}
        />
      </JigsawSection>
      <JigsawSection
        scope={scope}
        label="Placement"
        icon="map-pin"
        meta={location()?.label ?? 'Custom'}
      >
        <JigsawSelect
          label="Where"
          description="Sets the height, terrain and generation step below."
          value={location()?.id ?? 'custom'}
          options={[
            ...LOCATION_PRESETS.map(preset => ({
              value: preset.id,
              label: preset.label,
              description: preset.description
            })),
            ...(location() ? [] : [{ value: 'custom', label: 'Custom' }])
          ]}
          disabled={e.busy[0]()}
          onValueChange={id => {
            const preset = LOCATION_PRESETS.find(entry => entry.id === id)
            if (preset)
              scope.write(() =>
                e.updateStructureFields(
                  locationFields(preset).map(([name, value]) => [[name], value] as const),
                  'location'
                )
              )
          }}
        />
        <JigsawRow label="Start height">
          <SegmentedControl
            label="Start height"
            value={height().length > 1 ? 'random' : 'fixed'}
            options={[
              { value: 'fixed', label: 'Fixed' },
              { value: 'random', label: 'Random' }
            ]}
            disabled={e.busy[0]()}
            onValueChange={value => {
              const [first, last] = height()
              if (value === 'fixed' && last) setHeight([first!])
              else if (value === 'random' && !last)
                setHeight([first!, { ...first!, value: first!.value + 16 }])
            }}
          />
        </JigsawRow>
        <For each={height()} keyed={false}>
          {(end, index) => {
            const label = () => (height().length < 2 ? 'Height' : index ? 'To' : 'From')
            return (
              <JigsawRow label={label()}>
                <Select
                  size="xs"
                  class="min-w-0 flex-1"
                  ariaLabel={`${label()} measured`}
                  value={end().kind}
                  options={ANCHORS}
                  disabled={e.busy[0]()}
                  onValueChange={value => {
                    if (value) setHeightEnd(index, { kind: value })
                  }}
                />
                <JigsawNumber
                  hideLabel
                  label={label()}
                  value={end().value}
                  class="w-16 shrink-0"
                  disabled={e.busy[0]()}
                  onCommit={value => {
                    if (value !== null) setHeightEnd(index, { value })
                  }}
                />
              </JigsawRow>
            )
          }}
        </For>
        <JigsawSelect
          label="Relative to"
          description="Measure the start height from the terrain instead of Y 0."
          value={String(field('heightmap_projection') ?? 'none')}
          options={[
            { label: 'None (absolute)', value: 'none' },
            { label: 'World surface', value: 'world_surface' },
            { label: 'Ocean floor', value: 'ocean_floor' }
          ]}
          disabled={e.busy[0]()}
          onValueChange={value =>
            update(
              ['heightmap_projection'],
              value === 'none' ? undefined : value,
              'heightmap projection'
            )
          }
        />
        <JigsawSelect
          label="Terrain"
          value={String(field('terrain_adaptation') ?? 'none')}
          options={TERRAINS}
          disabled={e.busy[0]()}
          onValueChange={value =>
            update(
              ['terrain_adaptation'],
              value === 'none' ? undefined : value,
              'terrain adaptation'
            )
          }
        />
        <JigsawSelect
          label="Step"
          value={String(field('step') ?? 'surface_structures')}
          options={STEPS}
          disabled={e.busy[0]()}
          onValueChange={value => update(['step'], value, 'generation step')}
        />
        <JigsawNote>
          The preview has no terrain, so the game may place pieces differently.
        </JigsawNote>
      </JigsawSection>
      <JigsawSection
        scope={scope}
        label="Biomes"
        icon="trees"
        meta={biomeSummary(biomes())}
        actions={
          <Menu
            ariaLabel="Add a biome condition"
            disabled={e.busy[0]()}
            groups={biomeMenu(biomes(), setBiomes)}
            renderTrigger={attributes => (
              <ToolbarButton
                {...attributes}
                label="Add a biome condition"
                tooltip="Add"
                icon="plus"
                size="xs"
              />
            )}
          />
        }
      >
        <Show when={!biomes().children.length}>
          <JigsawNote>Generates in every biome. Add one to limit it.</JigsawNote>
        </Show>
        <BiomeFilterEditor value={biomes()} disabled={e.busy[0]()} onChange={setBiomes} />
      </JigsawSection>
      <JigsawSection
        scope={scope}
        label="Pool aliases"
        icon="shuffle"
        meta={
          aliases().length
            ? aliasNames(aliases()).map(shortIdentifier).join(', ') || `${aliases().length} unnamed`
            : 'None'
        }
        defaultOpen={false}
        description="An alias is a name that stands for a pool. With several pools, each copy of the structure draws one and uses it everywhere."
        actions={
          <Menu
            ariaLabel="Add a pool alias"
            disabled={e.busy[0]()}
            groups={[
              [
                {
                  id: 'alias',
                  label: 'Alias',
                  description: 'One name for one pool, or a random one',
                  iconName: 'shuffle',
                  onSelect: () => {
                    scope.sections.setOpen('Pool aliases', true)
                    setAddingAlias(true)
                  }
                },
                {
                  id: 'sets',
                  label: 'Sets of aliases',
                  description: 'Several names that change together',
                  iconName: 'layers',
                  onSelect: () => {
                    scope.sections.setOpen('Pool aliases', true)
                    setAliases([
                      ...aliases(),
                      { kind: 'group', options: [{ weight: 1, aliases: [] }] }
                    ])
                  }
                }
              ]
            ]}
            renderTrigger={attributes => (
              <ToolbarButton
                {...attributes}
                label="Add a pool alias"
                tooltip="Add"
                icon="plus"
                size="xs"
              />
            )}
          />
        }
      >
        <PoolAliasEditor
          scope={scope}
          value={aliases()}
          disabled={e.busy[0]()}
          adding={addingAlias() || !aliases().length}
          onAdded={() => setAddingAlias(false)}
          onChange={setAliases}
        />
      </JigsawSection>
      <JigsawSection
        scope={scope}
        label="World edges and water"
        icon="waves"
        meta={padding().top || padding().bottom ? 'Keeps a distance' : undefined}
        defaultOpen={false}
      >
        <For each={['top', 'bottom'] as const}>
          {side => (
            <JigsawNumber
              label={side === 'top' ? 'Off the top' : 'Off the bottom'}
              value={padding()[side]}
              min={0}
              disabled={e.busy[0]()}
              onCommit={value => {
                const next = { ...padding(), [side]: Math.max(0, value ?? 0) }
                update(
                  ['dimensional_padding'],
                  next.top || next.bottom ? next : undefined,
                  'world edge distance'
                )
              }}
            />
          )}
        </For>
        <JigsawSelect
          label="In water"
          value={String(field('liquid_settings') ?? 'apply_waterlogging')}
          options={[
            {
              value: 'apply_waterlogging',
              label: 'Get waterlogged',
              description: 'Stairs, slabs and fences keep the water around them.'
            },
            {
              value: 'ignore_waterlogging',
              label: 'Stay dry',
              description: 'Pieces replace the water they are placed in.'
            }
          ]}
          disabled={e.busy[0]()}
          onValueChange={value => update(['liquid_settings'], value, 'waterlogging')}
        />
      </JigsawSection>
    </>
  )
}

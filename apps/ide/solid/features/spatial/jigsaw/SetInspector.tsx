import { For, Show, untrack } from 'solid-js'
import { TooltipArea, Alert, Select, ToolbarButton } from '@salplabs/ui'
import { SET_ROOT } from '../../../../app/features/structure/jigsaw/jigsawEdits'
import { shortIdentifier } from '../../../../app/features/structure/jigsaw/jigsawModel'
import {
  matchRarity,
  randomSalt,
  RARITY_PRESETS,
  spacingSummary
} from '../../../../app/features/structure/jigsaw/jigsawSetup'
import { JigsawNote, JigsawNumber, JigsawRow, JigsawSection, JigsawSelect } from './JigsawFields'
import { share } from '../../../../app/features/structure/jigsaw/poolAliases'
import { WeightField } from './PoolAliasEditor'
import { RaritySelect } from './JigsawStart'
import { jsonField, numberValue, selectedSet, type InspectorScope } from './inspectorModel'
import { useJigsawJson } from './useJigsawJson'

export function SetInspector(props: { scope: InspectorScope }) {
  const scope = untrack(() => props.scope),
    e = scope.editor
  const raw = useJigsawJson(scope)
  const set = () => selectedSet(e)!
  const field = (name: string, fallback: number) =>
    numberValue(jsonField(raw(), SET_ROOT, 'placement', name), fallback)
  const update = (path: (string | number)[], value: unknown, label: string) =>
    scope.write(() => e.updateSet(set().path, [[path, value]], label))
  return (
    <>
      <JigsawSection
        scope={scope}
        label="How often"
        icon="dices"
        meta={matchRarity(field('spacing', 32), field('separation', 8))?.label ?? 'Custom'}
        description={`${spacingSummary(field('spacing', 32))}, and never closer than ${field('separation', 8) * 16} blocks to each other.`}
      >
        <JigsawRow label="Rarity">
          <RaritySelect
            value={matchRarity(field('spacing', 32), field('separation', 8))?.id ?? 'custom'}
            extra={{ value: 'custom', label: 'Custom' }}
            disabled={e.busy[0]()}
            onValueChange={id => {
              const preset = RARITY_PRESETS.find(entry => entry.id === id)
              if (preset)
                scope.write(() =>
                  e.updateSet(
                    set().path,
                    [
                      [['placement', 'spacing'], preset.spacing],
                      [['placement', 'separation'], preset.separation]
                    ],
                    'rarity'
                  )
                )
            }}
          />
        </JigsawRow>
        <JigsawNumber
          label="Spacing"
          unit="chunks"
          value={field('spacing', 32)}
          min={1}
          disabled={e.busy[0]()}
          onCommit={value => {
            if (value !== null) update(['placement', 'spacing'], Math.max(1, value), 'spacing')
          }}
        />
        <JigsawNumber
          label="Separation"
          unit="chunks"
          value={field('separation', 8)}
          min={0}
          disabled={e.busy[0]()}
          onCommit={value => {
            if (value !== null)
              update(['placement', 'separation'], Math.max(0, value), 'separation')
          }}
        />
        <Show when={field('separation', 8) >= field('spacing', 32)}>
          <Alert tone="danger" title="Separation must be smaller than spacing" />
        </Show>
        <JigsawRow label="Salt" description="Different salts keep sets with equal spacing apart.">
          <JigsawNumber
            hideLabel
            label="Salt"
            value={field('salt', 0)}
            disabled={e.busy[0]()}
            onCommit={value => {
              if (value !== null) update(['placement', 'salt'], value, 'salt')
            }}
          />
          <ToolbarButton
            size="xs"
            icon="dices"
            label="Random salt"
            disabled={e.busy[0]()}
            onClick={() => update(['placement', 'salt'], randomSalt(), 'salt')}
          />
        </JigsawRow>
        <JigsawSelect
          label="Spread"
          value={String(jsonField(raw(), SET_ROOT, 'placement', 'spread_type') ?? 'linear')}
          options={[
            { label: 'Linear (anywhere in the cell)', value: 'linear' },
            { label: 'Triangle (towards the center)', value: 'triangle' }
          ]}
          disabled={e.busy[0]()}
          onValueChange={value => update(['placement', 'spread_type'], value, 'spread type')}
        />
      </JigsawSection>
      <JigsawSection
        scope={scope}
        label="Structures"
        icon="puzzle"
        meta={String(set().structures.length)}
        description="One of these is built at each spot, drawn by weight."
      >
        <Show when={!set().structures.length}>
          <JigsawNote>Nothing to build yet. Add a jigsaw structure.</JigsawNote>
        </Show>
        <For each={set().structures} keyed={false}>
          {(entry, index) => (
            <div class="flex items-center gap-1">
              <TooltipArea class="min-w-0 flex-1 truncate" content={entry().identifier}>
                {shortIdentifier(entry().identifier)}
              </TooltipArea>
              <WeightField
                label={`Weight ${entry().identifier}`}
                value={entry().weight}
                share={share(entry().weight, set().structures)}
                min={1}
                disabled={e.busy[0]()}
                onCommit={value =>
                  update(['structures', index, 'weight'], value, 'structure weight')
                }
              />
              <ToolbarButton
                size="xs"
                icon="trash-2"
                label={`Remove ${entry().identifier}`}
                tooltip="Remove"
                disabled={e.busy[0]()}
                onClick={() => scope.write(() => e.removeSetEntry(set().path, index))}
              />
            </div>
          )}
        </For>
        <Select
          size="xs"
          ariaLabel="Add a structure"
          placeholder="Add a structure…"
          value={null}
          options={(e.model()?.graph.structures ?? [])
            .filter(
              entry => !set().structures.some(current => current.identifier === entry.identifier)
            )
            .map(entry => ({ label: entry.identifier, value: entry.identifier }))}
          disabled={e.busy[0]()}
          onValueChange={value => {
            if (value) scope.write(() => e.addSetEntry(set().path, value))
          }}
        />
      </JigsawSection>
    </>
  )
}

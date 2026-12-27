import {
  Button,
  Combobox,
  Input,
  InspectorSection,
  NumberScrubField,
  PropertyRow,
  SegmentedControl,
  Select,
  Switch,
  ToolbarButton
} from '@salpland/ui'
import { particleComponentPointer } from '@salpland/editor-particle'
import { createMemo, createSignal, For, Loading, Show } from 'solid-js'
import { PARTICLE_PREVIEW_PARENT_MODES } from '../../../app/features/particle/particleStudioData'
import { particleQueryValue } from '../../../app/features/particle/runtime/particleStageScene'
import type { ParticlePreviewSettings } from '../../../app/features/particle/types'
import { SavedScenarios } from '../studio/SavedScenarios'
import { ScenarioRow } from '../studio/ScenarioRow'
import { useParticle } from './ParticleContext'

type Movement = ParticlePreviewSettings['movement']
const MOVEMENTS: { value: Movement; label: string }[] = [
  { value: 'rest', label: 'Rest' },
  { value: 'walk', label: 'Walk' },
  { value: 'sprint', label: 'Sprint' }
]
const SPEEDS = [0.1, 0.25, 0.5, 1, 2, 4].map(value => ({
  value: String(value),
  label: `${value}×`
}))

const ANY_BLOCK = 'any'
/** Sky light outdoors at night. */
const NIGHT = 4

export function MovementControl() {
  const studio = useParticle().studio
  return (
    <SegmentedControl<Movement>
      label="Movement"
      value={studio.previewSettings.movement}
      options={MOVEMENTS}
      onValueChange={studio.scenario.setMovement}
    />
  )
}

/** The test situation. Nothing here is written to the particle file. */
export function ParticleScenarioPanel() {
  const studio = useParticle().studio
  const { scenario, transport, previewSettings: settings } = studio
  const [name, setName] = createSignal('')
  const [invalid, setInvalid] = createSignal(false)
  const lit = () =>
    studio.document.value(particleComponentPointer('particle_appearance_lighting')) !== undefined
  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      <InspectorSection
        label="Preset"
        icon="bookmark"
        density="dense"
        collapsible
        actions={<Button label="Reset" size="xs" variant="ghost" onClick={scenario.reset} />}
      >
        <PropertyRow label="Movement">
          <MovementControl />
        </PropertyRow>
        <SavedScenarios
          owner={scenario.owner()}
          canSave={scenario.canSave()}
          load={scenario.load}
          update={scenario.update}
          current={scenario.current}
          onApply={scenario.apply}
        />
      </InspectorSection>
      <Show when={scenario.manual()}>
        <InspectorSection
          label="Test spawner"
          icon="timer"
          meta="preview only"
          description="The game spawns this effect's particles. These numbers stand in for it."
          density="dense"
          collapsible
        >
          <PropertyRow label="Particles">
            <NumberScrubField
              ariaLabel="Particles per spawn"
              value={settings.spawnCount}
              placeholder="auto"
              min={1}
              step={1}
              class="min-w-0 flex-1"
              onValueChange={value => transport.updateSetting('spawnCount', Math.round(value))}
              onClear={() => transport.updateSetting('spawnCount', null)}
            />
          </PropertyRow>
          <PropertyRow label="Every">
            <NumberScrubField
              ariaLabel="Seconds between spawns"
              value={settings.spawnInterval}
              placeholder="when all are gone"
              min={0.05}
              step={0.1}
              unit="s"
              class="min-w-0 flex-1"
              onValueChange={value => transport.updateSetting('spawnInterval', value)}
              onClear={() => transport.updateSetting('spawnInterval', null)}
            />
          </PropertyRow>
        </InspectorSection>
      </Show>
      <InspectorSection
        label="Values from the game"
        icon="variable"
        meta={String(scenario.variables().length + scenario.queries().length)}
        density="dense"
        collapsible
      >
        <Show
          when={scenario.variables().length + scenario.queries().length}
          fallback={
            <p class="text-2xs text-[var(--salp-text-muted)]">
              This effect takes nothing from the game.
            </p>
          }
        >
          <ul aria-label="Values the effect reads" class="m-0 flex list-none flex-col gap-px p-0">
            <For each={scenario.variables()} keyed={entry => entry.name}>
              {entry => (
                <ScenarioRow
                  label={`variable.${entry().name}`}
                  kind="number"
                  value={entry().value}
                  onChange={value => scenario.setVariable(entry().name, value)}
                />
              )}
            </For>
            <For each={scenario.queries()} keyed={entry => entry.name}>
              {entry => (
                <ScenarioRow
                  label={`query.${entry().name}`}
                  kind={entry().kind}
                  value={entry().value}
                  track={entry().track}
                  onChange={value => scenario.setQuery(entry().name, value)}
                  onTrackChange={track => scenario.setTrack(entry().name, track)}
                />
              )}
            </For>
          </ul>
        </Show>
        <form
          class="flex items-center gap-1"
          onSubmit={event => {
            event.preventDefault()
            const added = scenario.setVariable(name(), 0)
            setInvalid(!added)
            if (added) setName('')
          }}
        >
          <Input
            ariaLabel="Variable name"
            size="xs"
            class="min-w-0 flex-1"
            placeholder="variable.name"
            value={name()}
            invalid={invalid()}
            error={invalid() ? 'Use a name like variable.size.' : undefined}
            onValueChange={value => {
              setName(value)
              setInvalid(false)
            }}
          />
          <Button label="Add" size="xs" variant="soft" type="submit" disabled={!name().trim()} />
        </form>
        <For each={scenario.variables().filter(entry => !entry.read)} keyed={entry => entry.name}>
          {entry => (
            <p class="flex items-center gap-1 text-3xs text-[var(--salp-text-muted)]">
              <span class="min-w-0 flex-1 truncate">
                {`The effect does not read variable.${entry().name}.`}
              </span>
              <ToolbarButton
                label={`Remove variable ${entry().name}`}
                tooltip="Remove"
                icon="x"
                size="xs"
                onClick={() => scenario.removeVariable(entry().name)}
              />
            </p>
          )}
        </For>
      </InspectorSection>
      <EntitySection />
      <InspectorSection label="Surroundings" icon="mountain" density="dense" collapsible>
        <PropertyRow label="Attached to">
          <Select
            ariaLabel="Attached to"
            size="xs"
            class="min-w-0 flex-1"
            value={settings.parentMode}
            options={PARTICLE_PREVIEW_PARENT_MODES}
            onValueChange={next =>
              next &&
              transport.updateSetting('parentMode', next as ParticlePreviewSettings['parentMode'])
            }
          />
        </PropertyRow>
        <Show when={settings.parentMode === 'locator' && studio.entity.locators().length}>
          <PropertyRow label="Locator">
            <Select
              ariaLabel="Locator"
              size="xs"
              class="min-w-0 flex-1"
              value={settings.entity?.locator ?? null}
              options={studio.entity.locators().map(value => ({ value, label: value }))}
              onValueChange={locator => {
                const entity = settings.entity
                if (entity && locator) studio.testOn({ ...entity, locator })
              }}
            />
          </PropertyRow>
        </Show>
        <Switch
          label="Solid ground"
          size="sm"
          checked={settings.groundCollision}
          onCheckedChange={checked => transport.updateSetting('groundCollision', checked)}
        />
        <PropertyRow label="Inside">
          <Select
            ariaLabel="Block around the effect"
            size="xs"
            class="min-w-0 flex-1"
            value={settings.block ?? ANY_BLOCK}
            options={[
              { value: ANY_BLOCK, label: 'Any block' },
              ...scenario.blocks().map(value => ({
                value,
                label: value.replace(/^minecraft:/, '').replaceAll('_', ' ')
              }))
            ]}
            onValueChange={next =>
              next && transport.updateSetting('block', next === ANY_BLOCK ? null : next)
            }
          />
        </PropertyRow>
        <PropertyRow label="Light">
          <NumberScrubField
            ariaLabel="Light level"
            value={settings.light}
            min={0}
            max={15}
            step={1}
            class="min-w-0 flex-1"
            onValueChange={value => transport.updateSetting('light', Math.round(value))}
          />
          <Button
            label={settings.light > NIGHT ? 'Night' : 'Day'}
            size="xs"
            variant="ghost"
            onClick={() => transport.updateSetting('light', settings.light > NIGHT ? NIGHT : 15)}
          />
        </PropertyRow>
        <Show when={settings.light < 15 && !lit()}>
          <p class="text-3xs text-[var(--salp-text-muted)]">
            This effect glows: turn on World light under Color and light to let it darken.
          </p>
        </Show>
      </InspectorSection>
      <InspectorSection label="Playback" icon="gauge" density="dense" collapsible>
        <PropertyRow label="Speed">
          <Select
            ariaLabel="Playback speed"
            size="xs"
            class="min-w-0 flex-1"
            value={String(settings.playbackSpeed)}
            options={SPEEDS}
            onValueChange={next => next && transport.updateSetting('playbackSpeed', Number(next))}
          />
        </PropertyRow>
        <Switch
          label="Show particle count"
          size="sm"
          checked={settings.showStats}
          onCheckedChange={checked => transport.updateSetting('showStats', checked)}
        />
      </InspectorSection>
      <p class="px-3 py-2 text-3xs text-[var(--salp-text-dimmed)]">
        A preview, not a game: nothing here is saved to the effect.
      </p>
    </div>
  )
}

/** The real entity to test on: one that fires the effect, or any other. */
function EntitySection() {
  const studio = useParticle().studio
  const settings = studio.previewSettings
  const [query, setQuery] = createSignal('')
  const all = createMemo(async () => {
    const context = studio.props.context
    if (!context?.entities) return []
    const found = await context
      .requestLightningCacheData({ fileType: 'clientEntity', cacheKey: 'identifier' })
      .catch(() => [])
    return Array.isArray(found) ? [...new Set(found)].sort() : []
  })
  const users = () => (studio.users() ?? []).map(user => user.identifier)
  const options = () => [
    ...users().map(value => ({ value, label: value, description: 'Fires this effect' })),
    ...all()
      .filter(value => !users().includes(value))
      .map(value => ({ value, label: value }))
  ]
  /** What the entity reads beyond the effect's own queries. */
  const queries = () => {
    const read = studio.scenario.queries().map(entry => entry.name)
    return studio.entity.queries().filter(entry => !read.includes(entry.name))
  }
  function pick(identifier: string | null) {
    setQuery('')
    if (!identifier) return studio.testOn(null)
    const user = studio.users()?.find(entry => entry.identifier === identifier)
    if (!user) return void studio.testOnIdentifier(identifier)
    studio.testOn({
      path: user.path,
      identifier,
      locator: user.firings.find(firing => firing.locator)?.locator ?? null
    })
  }
  return (
    <InspectorSection
      label="Entity"
      icon="box"
      meta={settings.entity?.identifier ?? 'None'}
      density="dense"
      collapsible
      actions={
        <Show when={settings.entity}>
          <Button label="Remove" size="xs" variant="ghost" onClick={() => studio.testOn(null)} />
        </Show>
      }
    >
      <PropertyRow label="Test on">
        <Loading
          fallback={
            <span class="text-2xs text-[var(--salp-text-muted)]">Looking for entities…</span>
          }
        >
          <Combobox
            ariaLabel="Test on entity"
            size="xs"
            class="min-w-0 flex-1"
            placeholder="Any entity"
            value={settings.entity?.identifier ?? null}
            options={options()}
            query={query()}
            onQueryChange={setQuery}
            onValueChange={pick}
            virtualization={{ rowHeight: 28 }}
          />
        </Loading>
      </PropertyRow>
      <Show when={studio.entity.problem()}>
        {message => (
          <p role="status" class="text-2xs text-[var(--salp-warning)]">
            {message()}
          </p>
        )}
      </Show>
      <Show when={queries().length}>
        <ul aria-label="Values the entity reads" class="m-0 flex list-none flex-col gap-px p-0">
          <For each={queries()} keyed={entry => entry.name}>
            {entry => (
              <ScenarioRow
                label={`query.${entry().name}`}
                kind={entry().kind}
                value={particleQueryValue(settings, entry().name)}
                track={settings.tracks[entry().name] ?? null}
                onChange={value => studio.scenario.setQuery(entry().name, value)}
                onTrackChange={track => studio.scenario.setTrack(entry().name, track)}
              />
            )}
          </For>
        </ul>
      </Show>
    </InspectorSection>
  )
}

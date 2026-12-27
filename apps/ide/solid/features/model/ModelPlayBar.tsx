import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import {
  Button,
  SegmentedControl,
  ToggleButton,
  ToolbarButton,
  ToolbarToggleButton,
  ViewportBar,
  ViewportBarDivider
} from '@salpland/ui'
import {
  entityQueries,
  queryKind,
  queryValue,
  SCENARIO_PRESETS
} from '../../../app/features/model/entityScenario'
import type { ModelPreviewController } from './useModelRuntime'
import { ModelVariantsGrid } from './ModelVariantsGrid'
import { variantAxes } from '../../../app/features/model/variantAxes'

/** `is_saddled` → `saddled`, as a chip reads. */
const chipLabel = (name: string) => name.replace(/^(?:is|has|can|was)_/, '').replace(/_/g, ' ')

/** The scenario shown beside the viewport (the studio's inspector) instead of over it. */
export type ScenarioPanel = { open: () => boolean; setOpen: (open: boolean) => void }

/** Runs animation and render controllers in the viewport. Chips set common entity states. */
export function ModelPlayBar(props: { preview: ModelPreviewController; scenario: ScenarioPanel }) {
  const exposed = () => props.preview.exposed
  const [playing, setPlaying] = createSignal(false)
  const [starting, setStarting] = createSignal(false)
  const [variants, setVariants] = createSignal(false)
  const hasVariants = createMemo(() => {
    const axes = variantAxes(exposed().entity())
    return !!(axes.rows || axes.columns)
  })
  let disposed = false
  const setRunning = (next: boolean) => {
    if (next === playing()) return
    setPlaying(next)
    exposed().setPlayActive(next)
    exposed().setGameView(next)
  }
  /** Play once the entity's particles and sounds have loaded, so its first state fires them. */
  const start = async () => {
    if (starting() || playing()) return
    setStarting(true)
    try {
      await exposed().preloadEntityEffects()
    } finally {
      setStarting(false)
    }
    if (!disposed) setRunning(true)
  }
  onCleanup(() => {
    disposed = true
    if (playing()) {
      exposed().setPlayActive(false)
      exposed().setGameView(false)
    }
  })
  const values = () => exposed().scenarioValues()
  const toggles = createMemo(() =>
    entityQueries(exposed().entity())
      .map(query => query.name)
      .filter(
        name => queryKind(name) === 'boolean' && !['is_moving', 'is_on_ground'].includes(name)
      )
      .slice(0, 6)
  )
  const movement = () =>
    SCENARIO_PRESETS.filter(preset => ['rest', 'walk', 'sprint'].includes(preset.id))
  const movementActive = (id: string) => {
    const preset = SCENARIO_PRESETS.find(entry => entry.id === id)!
    const keys = ['modified_move_speed', 'ground_speed']
    return keys.every(key => (values()[key] ?? 0) === (preset.values[key] ?? 0))
  }
  const setMovement = (id: string) => {
    // Resting here leaves movement unset, so the timeline's walk cycles still move.
    const preset = id === 'rest' ? {} : SCENARIO_PRESETS.find(entry => entry.id === id)!.values
    const next = { ...values() }
    for (const key of Object.keys(SCENARIO_PRESETS.find(entry => entry.id === 'sprint')!.values))
      delete next[key]
    exposed().setScenarioValues({ ...next, ...preset }, exposed().scenarioTracks())
  }
  const setToggle = (name: string, on: boolean) => {
    const next = { ...values() }
    if (on) next[name] = 1
    // A living entity's default (`is_alive`) is on: off is an explicit 0.
    else if (queryValue({}, name) !== 0) next[name] = 0
    else delete next[name]
    exposed().setScenarioValues(next, exposed().scenarioTracks())
  }
  const blocks = () => exposed().blockStates().length > 0
  return (
    <Show when={exposed().entity()?.definition || blocks()}>
      <div class="pointer-events-none absolute inset-x-2 bottom-10 z-20 flex justify-center">
        <ViewportBar ariaLabel="Play" role="group" nowrap class="gap-1.5 px-1.5 py-1">
          <Show when={exposed().entity()?.definition}>
            <Button
              label={playing() ? 'Stop' : 'Play'}
              icon={playing() ? 'square' : 'play'}
              size="xs"
              variant={playing() ? 'soft' : 'solid'}
              tone="primary"
              loading={starting()}
              loadingLabel="Loading effects"
              onClick={() => (playing() ? setRunning(false) : void start())}
            />
            <Show when={playing()}>
              <ViewportBarDivider />
              {/* The control asks for all the width there is; its own box keeps that from the chips. */}
              <div class="min-w-0">
                <SegmentedControl
                  label="Movement"
                  value={movement().find(preset => movementActive(preset.id))?.id ?? 'rest'}
                  options={movement().map(preset => ({ value: preset.id, label: preset.label }))}
                  onValueChange={id => setMovement(id)}
                />
              </div>
              <Show when={toggles().length}>
                <ViewportBarDivider />
                {/* One row always: chips that do not fit scroll instead of covering the model. */}
                <div class="flex min-w-0 gap-1.5 overflow-x-auto [scrollbar-width:none]">
                  <For each={toggles()}>
                    {name => (
                      <ToggleButton
                        label={chipLabel(name)}
                        size="xs"
                        class="shrink-0"
                        pressed={queryValue(values(), name) !== 0}
                        onPressedChange={on => setToggle(name, on)}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </Show>
            <ViewportBarDivider />
          </Show>
          <Show when={hasVariants()}>
            <ToolbarButton
              label="See every variant at once"
              tooltip="Variants"
              icon="layout-grid"
              size="xs"
              onClick={() => setVariants(true)}
            />
          </Show>
          <ToolbarToggleButton
            label={
              blocks()
                ? 'Block states in the inspector'
                : 'Queries, saved scenarios and the trace in the inspector'
            }
            tooltip={blocks() ? 'States' : 'Scenario'}
            icon="sliders-horizontal"
            size="xs"
            pressed={props.scenario.open()}
            onPressedChange={open => props.scenario.setOpen(open)}
          />
        </ViewportBar>
      </div>
      <Show when={variants()}>
        <ModelVariantsGrid
          preview={props.preview}
          onClose={() => setVariants(false)}
          onPick={() => void start()}
        />
      </Show>
    </Show>
  )
}

import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import {
  TooltipArea,
  Badge,
  Button,
  Icon,
  InspectorSection,
  Select,
  Switch,
  ToolbarButton
} from '@salpland/ui'
import {
  entityQueries,
  entityVariables,
  queryValue,
  SCENARIO_PRESETS,
  unsupportedQueries,
  type DriveTrack,
  type ScenarioVariable
} from '../../../app/features/model/entityScenario'
import { SavedScenarios } from '../studio/SavedScenarios'
import { ScenarioRow, ScenarioValueField } from '../studio/ScenarioRow'
import type { TraceFrame, TransitionInspection } from '@salpland/model-viewer/core'
import type { ModelPreviewController } from './useModelRuntime'
import { ModelPlayTrace } from './ModelPlayTrace'
import { ModelBlockStates } from './ModelBlockStates'

export function ModelPlay(props: { preview: ModelPreviewController }) {
  const exposed = () => props.preview.exposed

  const queries = createMemo(() => entityQueries(exposed().entity()))
  const variables = createMemo(() => entityVariables(exposed().entity()))
  const unsupported = createMemo(() => unsupportedQueries(exposed().entity()))
  const values = () => exposed().scenarioValues()
  const held = () => exposed().scenarioVariables()
  const hold = (name: string, value: number | null) => {
    const next = { ...held() }
    if (value === null) delete next[name]
    else next[name] = value
    exposed().setScenario({ values: values(), tracks: tracks(), variables: next })
  }
  const untouched = () => [values(), tracks(), held()].every(record => !Object.keys(record).length)
  const tracks = () => exposed().scenarioTracks()
  const set = (name: string, value: number) =>
    exposed().setScenarioValues({ ...values(), [name]: value }, tracks())
  const setTrack = (name: string, track: DriveTrack | null) => {
    const next = { ...tracks() }
    if (track) next[name] = track
    else delete next[name]
    exposed().setScenarioValues(values(), next)
  }

  const owner = () => {
    const description = exposed().entity()?.definition?.description as
      | { identifier?: unknown }
      | undefined
    return typeof description?.identifier === 'string' ? description.identifier : 'entity'
  }
  const preset = createMemo(
    () => SCENARIO_PRESETS.find(entry => sameValues(entry.values, values()))?.id ?? null
  )

  type ControllerView = { id: string; state: string; transitions: TransitionInspection[] }
  const [controllers, setControllers] = createSignal<ControllerView[]>([])
  const [frames, setFrames] = createSignal<readonly TraceFrame[]>([])
  // What scripts give the variables now; those a scenario holds read as held.
  const [live, setLive] = createSignal<Record<string, number>>({})
  const poll = setInterval(() => {
    const read = Object.fromEntries(
      variables().map(({ name }) => [name, exposed().evaluateEntity(`variable.${name}`) ?? 0])
    )
    if (!sameValues(read, live())) setLive(read)
    const next = Object.entries(exposed().controllerStates()).map(([id, state]) => ({
      id,
      state,
      transitions: exposed().controllerTransitions(id)
    }))
    if (JSON.stringify(next) !== JSON.stringify(controllers())) setControllers(next)
    const trace = exposed().entityTrace()
    if (trace.at(-1) !== frames().at(-1)) setFrames([...trace])
  }, 150)
  onCleanup(() => clearInterval(poll))

  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      <ModelBlockStates preview={props.preview} />
      <Show
        when={exposed().entity()?.definition}
        fallback={
          <Show when={!exposed().blockStates().length}>
            <div class="flex flex-col items-center gap-2 px-3 py-4 text-center">
              <Icon name="play" size="md" class="text-[var(--salp-text-dimmed)]" />
              <p class="text-2xs text-[var(--salp-text-muted)]">
                No client entity or attachable shows this model, so there is nothing to play.
              </p>
            </div>
          </Show>
        }
      >
        <Show when={exposed().isAttachable()}>
          <Switch
            label="On a player"
            description="Show the attachable on Steve, posed by the bones it shares with the player."
            size="sm"
            checked={exposed().wearerShown()}
            onCheckedChange={checked => void exposed().setWearerShown(checked)}
          />
        </Show>
        <InspectorSection
          label="Preset"
          icon="bookmark"
          density="dense"
          collapsible
          actions={
            <Button
              label="Reset"
              size="xs"
              variant="ghost"
              disabled={untouched()}
              onClick={() => exposed().setScenario({ values: {} })}
            />
          }
        >
          <Select
            ariaLabel="Scenario preset"
            class="w-full"
            size="xs"
            placeholder={untouched() ? 'Not set' : 'Custom'}
            value={preset()}
            options={SCENARIO_PRESETS.map(entry => ({ value: entry.id, label: entry.label }))}
            onValueChange={id => {
              const next = SCENARIO_PRESETS.find(entry => entry.id === id)
              if (next) exposed().setScenarioValues({ ...next.values })
            }}
          />
          <SavedScenarios
            owner={owner()}
            canSave={exposed().canSaveScenarios()}
            load={exposed().loadScenarioFile}
            update={exposed().updateScenarioFile}
            current={() => ({
              values: { ...values() },
              ...(Object.keys(tracks()).length ? { tracks: { ...tracks() } } : {}),
              ...(Object.keys(held()).length ? { variables: { ...held() } } : {})
            })}
            onApply={entry => exposed().setScenario(entry)}
          />
        </InspectorSection>
        <InspectorSection
          label="Queries"
          icon="variable"
          meta={String(queries().length)}
          density="dense"
          collapsible
        >
          <Show
            when={queries().length}
            fallback={
              <p class="text-2xs text-[var(--salp-text-muted)]">This entity reads no queries.</p>
            }
          >
            <ul
              aria-label="Queries the entity reads"
              class="m-0 flex list-none flex-col gap-px p-0"
            >
              <For each={queries()}>
                {query => (
                  <ScenarioRow
                    label={`query.${query.name}`}
                    kind={query.kind}
                    value={queryValue(values(), query.name)}
                    track={tracks()[query.name] ?? null}
                    onChange={value => set(query.name, value)}
                    onTrackChange={track => setTrack(query.name, track)}
                  />
                )}
              </For>
            </ul>
          </Show>
        </InspectorSection>
        <Show when={variables().length}>
          <InspectorSection
            label="Variables"
            icon="variable"
            meta={String(variables().length)}
            density="dense"
            collapsible
          >
            <ul
              aria-label="Variables the entity uses"
              class="m-0 flex list-none flex-col gap-px p-0"
            >
              <For each={variables()}>
                {variable => (
                  <VariableRow
                    variable={variable}
                    held={held()[variable.name] ?? null}
                    live={live()[variable.name] ?? 0}
                    onHold={hold}
                  />
                )}
              </For>
            </ul>
            <p class="px-1 text-3xs text-[var(--salp-text-dimmed)]">
              A value you set replaces what the entity's scripts give the variable.
            </p>
          </InspectorSection>
        </Show>
        <Show when={unsupported().length}>
          <InspectorSection
            label="Not simulated"
            icon="info"
            meta={String(unsupported().length)}
            density="dense"
            collapsible
          >
            <p class="px-1 text-3xs text-[var(--salp-text-dimmed)]">
              These queries need a running game. They read 0 here.
            </p>
            <ul
              aria-label="Queries the preview can't simulate"
              class="m-0 flex list-none flex-col gap-1 p-0"
            >
              <For each={unsupported()}>
                {query => (
                  <li class="flex min-w-0 flex-col px-1">
                    <TooltipArea
                      class="truncate font-mono text-2xs"
                      content={`query.${query.name}(…)`}
                    >
                      query.{query.name}(…)
                    </TooltipArea>
                    <span class="text-3xs text-[var(--salp-text-muted)]">{query.reason}</span>
                  </li>
                )}
              </For>
            </ul>
          </InspectorSection>
        </Show>
        <InspectorSection label="Controllers" icon="workflow" density="dense" collapsible>
          <Show
            when={controllers().length}
            fallback={
              <p class="text-2xs text-[var(--salp-text-muted)]">
                No animation controller is running.
              </p>
            }
          >
            <ul aria-label="Controller states" class="m-0 flex list-none flex-col gap-1 p-0">
              <For each={controllers()} keyed={item => item.id}>
                {controller => (
                  <li class="flex min-w-0 flex-col gap-0.5 px-1 py-0.5">
                    <div class="flex min-w-0 items-center gap-1.5">
                      <TooltipArea
                        class="min-w-0 flex-1 truncate font-mono text-2xs"
                        content={controller().id}
                      >
                        {controller().id.replace(/^controller\.animation\./, '')}
                      </TooltipArea>
                      <Badge label={controller().state} size="xs" tone="primary" />
                    </div>
                    <Show when={controller().transitions.length}>
                      <ul
                        aria-label={`Transitions out of ${controller().state}`}
                        class="m-0 flex list-none flex-col gap-px ps-2"
                      >
                        <For each={controller().transitions} keyed={false}>
                          {transition => (
                            <li class="flex min-w-0 items-center gap-1 text-3xs">
                              <span class="shrink-0 text-[var(--salp-text-muted)]">
                                → {transition().target}
                              </span>
                              <TooltipArea
                                class="min-w-0 flex-1 truncate font-mono text-[var(--salp-text-dimmed)]"
                                content={transition().condition}
                              >
                                {transition().condition}
                              </TooltipArea>
                              <Badge
                                label={
                                  transition().value === null
                                    ? 'error'
                                    : transition().value !== 0
                                      ? 'true'
                                      : 'false'
                                }
                                size="xs"
                                variant="soft"
                                tone={
                                  transition().value === null
                                    ? 'danger'
                                    : transition().value !== 0
                                      ? 'success'
                                      : 'default'
                                }
                              />
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </InspectorSection>
        <InspectorSection
          label="Trace"
          icon="history"
          meta="last 10 s · press to look back"
          density="dense"
          collapsible
        >
          <ModelPlayTrace frames={frames()} onRewind={time => exposed().rewindTo(time)} />
        </InspectorSection>
        <p class="px-2 py-2 text-3xs text-[var(--salp-text-dimmed)]">
          A preview, not a game, and nothing is saved to the entity. The scenario also drives the
          timeline. Queries not set here read 0, but clips in the timeline keep walking until you
          set the movement queries. Playback sets anim_time, delta_time and life_time.
        </p>
      </Show>
    </div>
  )
}

function VariableRow(props: {
  variable: ScenarioVariable
  held: number | null
  live: number
  onHold: (name: string, value: number | null) => void
}) {
  const label = () => `variable.${props.variable.name}`
  return (
    <li class="grid min-w-0 grid-cols-[minmax(0,1fr)_6.5rem_auto] items-center gap-1 px-1">
      <span class="flex min-w-0 flex-col">
        <TooltipArea class="truncate font-mono text-2xs text-[var(--salp-text)]" content={label()}>
          {label()}
        </TooltipArea>
        <span class="text-3xs text-[var(--salp-text-dimmed)]">
          {props.held !== null
            ? 'Set here'
            : props.variable.assigned
              ? 'Set by its scripts'
              : 'Only the game sets it'}
        </span>
      </span>
      <ScenarioValueField
        label={label()}
        kind={props.variable.kind}
        value={props.held ?? props.live}
        onChange={value => props.onHold(props.variable.name, value)}
      />
      <ToolbarButton
        label={`Stop setting ${label()}`}
        tooltip="Unset"
        icon="x"
        size="xs"
        disabled={props.held === null}
        onClick={() => props.onHold(props.variable.name, null)}
      />
    </li>
  )
}

function sameValues(left: Record<string, number>, right: Record<string, number>) {
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => left[key] === right[key])
}

import { createEffect, createMemo, createSignal } from '@solidjs/signals'
import {
  bonePatternMatcher,
  EntityRuntime,
  type EntityState,
  type RenderFrame,
  type TraceFrame,
  type TransitionInspection
} from '@salplabs/model-viewer/core'
import { shallowEqual } from '~/shared/shallowEqual'
import {
  clipScenarioFor,
  entityScripts,
  loadScenarioFile,
  scenarioFor,
  updateScenarioFile,
  type DriveTrack,
  type SavedScenario,
  type ScenarioFile,
  type ScenarioValues
} from '../../entityScenario'
import type { PreviewEffects } from './effects'
import type { PreviewLayers } from './layers'
import type { PreviewOwner } from './owner'
import type { PreviewPasses } from './passes'
import type { ViewerHandle, PreviewHost } from './types'
import type { PreviewViewer } from './viewer'

/** Runs the entity in the viewer under a scenario, and reads from the running entity. */
export function createPreviewPlayback(
  { props, viewerSession }: PreviewHost,
  {
    owner: { entityState },
    passes,
    stage: { followRuntime },
    effects,
    layers
  }: {
    owner: PreviewOwner
    passes: PreviewPasses
    stage: PreviewViewer
    effects: PreviewEffects
    layers: PreviewLayers
  }
) {
  const [scenarioValues, writeScenarioValues] = createSignal<ScenarioValues>({})
  const [scenarioTracks, setScenarioTracks] = createSignal<Record<string, DriveTrack>>({})
  const [scenarioVariables, setScenarioVariables] = createSignal<ScenarioValues>({})
  // Plain mirrors: a setter's write is not readable from its signal until the next flush.
  let scenario: Required<Omit<SavedScenario, 'name'>> = { values: {}, tracks: {}, variables: {} }
  let clipScenario = clipScenarioFor({}, {}, {})
  /** Run the entity, when it runs, and the timeline's clips under the scenario. */
  function applyScenario(viewer: ViewerHandle) {
    viewer.setEntityScenario?.(
      scenarioFor(scenario.values, () => performance.now() / 1000, scenario.tracks),
      scenario.variables
    )
    viewer.setClipScenario?.(clipScenario)
  }
  function changeScenario(
    values: ScenarioValues,
    tracks: Record<string, DriveTrack>,
    variables: ScenarioValues
  ) {
    writeScenarioValues(values)
    setScenarioTracks(tracks)
    setScenarioVariables(variables)
    scenario = { values, tracks, variables }
    clipScenario = clipScenarioFor(values, tracks, variables, clipScenario.scripts)
    const viewer = viewerSession.snapshot()
    if (viewer) applyScenario(viewer)
  }
  // The timeline's clips read the variables the entity's scripts set.
  createEffect(
    () => entityState(),
    state => {
      const { values, tracks, variables } = scenario
      clipScenario = clipScenarioFor(values, tracks, variables, entityScripts(state))
      viewerSession.snapshot()?.setClipScenario?.(clipScenario)
    }
  )
  let playUsers = 0
  let playing = false
  /** The current game view, readable right after a write. */
  let gameViewOn = false
  const liveControllerStates = createMemo<Record<string, string>>(
    () => {
      followRuntime()
      return { ...inspectionRuntime()?.states }
    },
    { equals: shallowEqual, lazy: true }
  )
  /**
   * The clips Play runs now, so Parts can mark them. A preview's resting entity and a variant
   * capture run the entity too, but they are not Play.
   */
  const liveClips = createMemo<readonly string[]>(
    () => {
      followRuntime()
      const clips = playing
        ? (viewerSession.snapshot()?.getModel?.().animator.getEntityRuntime()?.current ?? [])
        : []
      return clips.filter(clip => clip.weight > 0).map(clip => clip.id)
    },
    { equals: shallowEqual, lazy: true }
  )

  /**
   * The entity to inspect: the running one while Play runs it, else a copy
   * settled at rest under the scenario's queries. Panels read states,
   * conditions and texture layers from it without posing the edited model.
   */
  let inspector: { state: EntityState; scenario: string; runtime: EntityRuntime } | null = null
  function inspectionRuntime(): Pick<
    EntityRuntime,
    'states' | 'render' | 'evaluate' | 'inspectTransitions'
  > | null {
    const live = viewerSession.snapshot()?.getModel?.().animator.getEntityRuntime()
    if (live) return live
    const state = entityState()
    if (!state?.definition) return (inspector = null)
    const values = scenarioValues()
    const tracks = scenarioTracks()
    const variables = scenarioVariables()
    const key = JSON.stringify([values, tracks, variables])
    if (inspector?.state === state && inspector.scenario === key) return inspector.runtime
    const scenario = scenarioFor(values, () => 0, tracks)
    const runtime = new EntityRuntime(state.definition, scenario)
    runtime.setScenario(scenario, variables)
    // A controller takes one transition per frame: a few frames reach the state it rests in.
    let states = ''
    for (let frame = 0; frame < 8; frame++) {
      runtime.tick(0)
      const next = JSON.stringify(runtime.states)
      if (next === states) break
      states = next
    }
    inspector = { state, scenario: key, runtime }
    return runtime
  }

  /**
   * Run the entity in the viewer: always in a preview, and in an editor only
   * while the Play dock is open, so geometry edits keep the bind pose. Pass a
   * `state` that was just written: its signal changes only with the next flush.
   */
  function applyEntity(state = entityState()) {
    const viewer = viewerSession.snapshot()
    if (!viewer) return
    const running = !props.geometryOverride || playing
    viewer.setClipScenario?.(clipScenario)
    viewer.setEntityState?.(running ? state : null)
    // Play runs the entity as the game does: what its clips and states fire plays too.
    if (playing && state) effects.wireEntityEffects(viewer, state)
    // Effects preloaded for a Play about to start stay until it starts.
    else if (!effects.isPreloading()) effects.releaseEntityEffects()
    if (!running) {
      viewer.setEntityRendering?.(false)
      layers.releaseLayerAssets()
      passes.releaseEntityPasses()
      layers.restoreArtistTexture()
      return
    }
    applyScenario(viewer)
    if (!gameViewOn) {
      layers.releaseLayerAssets()
      passes.releaseEntityPasses()
      layers.restoreArtistTexture()
    }
    viewer.setEntityRendering?.(
      gameViewOn,
      references => void layers.applyTextureLayers(references),
      next => void passes.applyEntityPasses(next)
    )
    // Leaving the game view drops the controllers' passes, not the wearer.
    passes.drawPasses()
  }

  return {
    applyScenario,
    applyEntity,
    heldVariables: () => scenario.variables,
    exposed: {
      scenarioValues: () => scenarioValues(),
      setScenarioValues: (values: ScenarioValues, tracks: Record<string, DriveTrack> = {}) =>
        changeScenario(values, tracks, scenario.variables),
      /** Variables the scenario holds at a value, by name. */
      scenarioVariables: () => scenarioVariables(),
      /** Change the whole scenario: queries, tracks and held variables. */
      setScenario: (next: Omit<SavedScenario, 'name'>) =>
        changeScenario(next.values, next.tracks ?? {}, next.variables ?? {}),
      /** Queries the scenario drives over time, by name. */
      scenarioTracks: () => scenarioTracks(),
      /** The project's saved scenarios (`salp/scenarios.json`); empty when there are none. */
      loadScenarioFile: () => loadScenarioFile(props.context),
      /** Whether scenarios can be saved to the project. */
      canSaveScenarios: () => !!props.context?.writeText,
      /** Change one entity's saved scenarios in the file as it is now. */
      updateScenarioFile: (owner: string, change: (file: ScenarioFile) => ScenarioFile) =>
        updateScenarioFile(props.context, owner, change),
      /** Whether the viewer draws the render controllers' parts, materials, tints and texture. */
      setGameView: (enabled: boolean) => {
        gameViewOn = enabled
        applyEntity()
      },
      /**
       * A panel that runs the entity (Play, Logic) opened or closed: an editor
       * runs the entity only while one of them is open.
       */
      setPlayActive: (active: boolean) => {
        playUsers = Math.max(0, playUsers + (active ? 1 : -1))
        if (playing === playUsers > 0) return
        playing = playUsers > 0
        applyEntity()
      },
      preloadEntityEffects: effects.preloadEntityEffects,
      /** Each running animation controller's current state. */
      controllerStates: (): Record<string, string> => liveControllerStates(),
      /** The clips the running entity plays now, by identifier; none while Play is off. */
      activeClips: (): readonly string[] => liveClips(),
      /** Hold the entity at a moment of its trace (entity time); null plays on. */
      rewindTo: (time: number | null) => viewerSession.snapshot()?.rewindEntity?.(time),
      /** The bones of the model shown now, by name. */
      boneNames: (): string[] => {
        followRuntime()
        return [...(viewerSession.snapshot()?.getModel?.()?.getBoneMap().keys() ?? [])]
      },
      /** Outline the bones a pattern (`leg*`) matches; null clears. */
      highlightBones: (pattern: string | null) => {
        const viewer = viewerSession.snapshot()
        if (!viewer?.setHighlightedBones) return
        const bones = [...(viewer.getModel?.()?.getBoneMap().keys() ?? [])]
        const matcher = pattern ? bonePatternMatcher(pattern) : null
        viewer.setHighlightedBones(matcher ? bones.filter(bone => matcher.test(bone)) : [])
      },
      renderFrame: (): RenderFrame | null => {
        followRuntime()
        return (
          inspectionRuntime()?.render(viewerSession.snapshot()?.getModel?.().bones ?? []) ?? null
        )
      },
      /** A Molang expression's value in the running entity's scope, or null. */
      evaluateEntity: (expression: string): number | null => {
        followRuntime()
        return inspectionRuntime()?.evaluate(expression) ?? null
      },
      /** The entity's recent frames, oldest first (about ten seconds of play). */
      entityTrace: (): readonly TraceFrame[] => {
        followRuntime()
        return viewerSession.snapshot()?.getModel?.().animator.getEntityRuntime()?.trace ?? []
      },
      /** A controller's transitions out of its current state, with their condition values now. */
      controllerTransitions: (id: string): TransitionInspection[] => {
        followRuntime()
        return inspectionRuntime()?.inspectTransitions(id) ?? []
      }
    }
  }
}
export type PreviewPlayback = ReturnType<typeof createPreviewPlayback>

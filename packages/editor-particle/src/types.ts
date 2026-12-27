export type ResolvedParticleAssets = {
  particlePath: string
  texturePath: string | null
}

export type ParticlePreviewParentMode = 'world' | 'entity' | 'locator'
/** How the thing carrying the emitter moves, so trails can be judged. */
export type ParticlePreviewMovement = 'rest' | 'walk' | 'sprint'
export const PARTICLE_PREVIEW_SETTINGS_VERSION = 3

/** The test situation and stage display. Nothing here is written to the particle file. */
export type ParticlePreviewSettings = {
  /** Simulation multiplier; does not change the authored effect. */
  playbackSpeed: number
  /** Play again when the effect ends. */
  loop: boolean
  movement: ParticlePreviewMovement
  parentMode: ParticlePreviewParentMode
  /** The entity the effect is tested on, and the locator it is attached to there. */
  entity: { path: string; identifier: string; locator: string | null } | null
  groundCollision: boolean
  /** The block everything above the ground is in; `null` leaves out what depends on it. */
  block: string | null
  /** Block light from 0 to 15; night outdoors is 4. */
  light: number
  /** Stands in for the game code feeding an emitter that spawns on demand; `null` is automatic. */
  spawnCount: number | null
  /** Seconds between spawns; `null` spawns again once every particle is gone. */
  spawnInterval: number | null
  /** Values the game would supply, by name without the `variable.` or `query.` prefix. */
  variables: Record<string, number>
  queries: Record<string, number>
  /** Queries that change over effect time, as `[seconds, value]` keys; they win over `queries`. */
  tracks: Record<string, [number, number][]>
  showGrid: boolean
  showAxes: boolean
  showStats: boolean
  /** Draw the emitter shape and direction gizmo in the viewport. */
  showEmitterShape: boolean
}

export const DEFAULT_PARTICLE_PREVIEW_SETTINGS: ParticlePreviewSettings = {
  playbackSpeed: 1,
  loop: true,
  movement: 'rest',
  parentMode: 'world',
  entity: null,
  groundCollision: true,
  block: null,
  light: 15,
  spawnCount: null,
  spawnInterval: null,
  variables: {},
  queries: {},
  tracks: {},
  showGrid: true,
  showAxes: true,
  showStats: true,
  showEmitterShape: true
}

/** A copy whose value tables are its own. */
export function copyParticlePreviewSettings(
  settings: ParticlePreviewSettings
): ParticlePreviewSettings {
  return {
    ...settings,
    entity: settings.entity && { ...settings.entity },
    variables: { ...settings.variables },
    queries: { ...settings.queries },
    tracks: { ...settings.tracks }
  }
}

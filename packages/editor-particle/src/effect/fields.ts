import type { ParticleValueKind } from './values'

/**
 * When the game reads a field, which decides what the field can do. A value
 * read once cannot change over a particle's life, and `math.random` in a value
 * read every frame flickers.
 */
export type ParticleFieldReads =
  | 'constant'
  | 'loop'
  | 'emit'
  | 'rate'
  | 'lifetime'
  | 'birth'
  | 'frame'

export type ParticleField = {
  label: string
  reads: ParticleFieldReads
  /** What the game uses while the field is absent. */
  fallback: number
  unit?: string
  step?: number
  min?: number
  max?: number
  /** The field is a yes-or-no question, so a range or a ramp has no meaning. */
  condition?: boolean
}

const birth = (label: string, rest: Partial<ParticleField> = {}): ParticleField => ({
  label,
  reads: 'birth',
  fallback: 0,
  ...rest
})
const frame = (label: string, rest: Partial<ParticleField> = {}): ParticleField => ({
  label,
  reads: 'frame',
  fallback: 0,
  ...rest
})
const loop = (label: string, rest: Partial<ParticleField> = {}): ParticleField => ({
  label,
  reads: 'loop',
  fallback: 0,
  min: 0,
  ...rest
})
const constant = (label: string, rest: Partial<ParticleField> = {}): ParticleField => ({
  label,
  reads: 'constant',
  fallback: 0,
  min: 0,
  ...rest
})

const UV = 'particle_appearance_billboard/uv'
const shape = (name: string) => ({
  [`emitter_shape_${name}/offset`]: birth('Offset'),
  [`emitter_shape_${name}/direction`]: birth('Direction')
})

/** Facts per component path. Axes of a vector share their vector's entry. */
const PARTICLE_FIELDS: Readonly<Record<string, ParticleField>> = {
  'emitter_rate_steady/spawn_rate': {
    label: 'Rate',
    reads: 'rate',
    fallback: 1,
    unit: '/s',
    min: 0
  },
  'emitter_rate_steady/max_particles': loop('Maximum', { fallback: 50, step: 1 }),
  'emitter_rate_instant/num_particles': loop('Amount', { fallback: 10, step: 1 }),
  'emitter_rate_manual/max_particles': loop('Maximum', { fallback: 50, step: 1 }),
  'emitter_lifetime_looping/active_time': loop('Active', { fallback: 10, unit: 's' }),
  'emitter_lifetime_looping/sleep_time': loop('Rest', { unit: 's' }),
  'emitter_lifetime_once/active_time': loop('Active', { fallback: 10, unit: 's' }),
  'emitter_lifetime_expression/activation_expression': {
    label: 'Active while',
    reads: 'emit',
    fallback: 1,
    condition: true
  },
  'emitter_lifetime_expression/expiration_expression': {
    label: 'Ends when',
    reads: 'emit',
    fallback: 0,
    condition: true
  },
  ...shape('point'),
  ...shape('sphere'),
  ...shape('box'),
  ...shape('disc'),
  ...shape('entity_aabb'),
  ...shape('custom'),
  'emitter_shape_sphere/radius': birth('Radius', { fallback: 1, min: 0, step: 0.05 }),
  'emitter_shape_disc/radius': birth('Radius', { fallback: 1, min: 0, step: 0.05 }),
  'emitter_shape_disc/plane_normal': birth('Plane'),
  'emitter_shape_box/half_dimensions': birth('Half size', { min: 0, step: 0.05 }),
  particle_initial_speed: birth('Start speed', { unit: '/s' }),
  'particle_initial_spin/rotation': birth('Start rotation', { unit: '°', step: 1 }),
  'particle_initial_spin/rotation_rate': birth('Spin', { unit: '°/s', step: 1 }),
  'particle_motion_dynamic/linear_acceleration': frame('Acceleration'),
  'particle_motion_dynamic/linear_drag_coefficient': frame('Drag', { min: 0 }),
  'particle_motion_dynamic/rotation_acceleration': frame('Spin acceleration', {
    unit: '°/s²',
    step: 1
  }),
  'particle_motion_dynamic/rotation_drag_coefficient': frame('Spin drag', { min: 0 }),
  'particle_motion_parametric/relative_position': frame('Position'),
  'particle_motion_parametric/direction': frame('Path direction'),
  'particle_motion_parametric/rotation': frame('Path rotation', { unit: '°', step: 1 }),
  'particle_appearance_billboard/size': frame('Size', { fallback: 0.2, step: 0.01 }),
  'particle_appearance_billboard/direction/min_speed_threshold': constant('Min speed', {
    fallback: 0.01
  }),
  'particle_appearance_billboard/direction/custom_direction': frame('Custom direction'),
  [`${UV}/texture_width`]: constant('Texture width', { fallback: 1, step: 1 }),
  [`${UV}/texture_height`]: constant('Texture height', { fallback: 1, step: 1 }),
  [`${UV}/uv`]: frame('Offset', { step: 1 }),
  [`${UV}/uv_size`]: frame('Size', { step: 1 }),
  [`${UV}/flipbook/base_UV`]: frame('First frame', { step: 1 }),
  [`${UV}/flipbook/size_UV`]: constant('Frame size', { step: 1 }),
  [`${UV}/flipbook/step_UV`]: constant('Step', { step: 1, min: undefined }),
  [`${UV}/flipbook/frames_per_second`]: constant('Frames per second', { fallback: 8, step: 1 }),
  [`${UV}/flipbook/max_frame`]: frame('Frames', { fallback: 1, step: 1, min: 1 }),
  'particle_appearance_tinting/color': frame('Color', { fallback: 1, min: 0, max: 1, step: 0.05 }),
  'particle_appearance_tinting/color/interpolant': frame('Follows', { step: 0.05 }),
  'particle_motion_collision/enabled': frame('Enabled while', { fallback: 1, condition: true }),
  'particle_motion_collision/collision_radius': constant('Radius', { max: 0.5, step: 0.05 }),
  'particle_motion_collision/coefficient_of_restitution': constant('Bounce', { step: 0.05 }),
  'particle_motion_collision/collision_drag': constant('Drag'),
  'particle_lifetime_expression/max_lifetime': birth('Lifetime', {
    reads: 'lifetime',
    fallback: 1,
    unit: 's',
    min: 0
  }),
  'particle_lifetime_expression/expiration_expression': frame('Ends when', { condition: true }),
  particle_kill_plane: constant('Kill plane', { min: undefined })
}

const UNKNOWN: ParticleField = { label: 'Value', reads: 'birth', fallback: 0 }

const knownField = (pointer: string): ParticleField | undefined =>
  PARTICLE_FIELDS[
    pointer.replace(/^\/particle_effect\/components\/(?:minecraft:)?/, '').replace(/\/\d+$/, '')
  ]

export const particleField = (pointer: string): ParticleField => knownField(pointer) ?? UNKNOWN

/** Whether the pointer names one axis of a vector, rather than a key such as a timeline's `1`. */
export const isParticleAxis = (pointer: string): boolean =>
  /\/\d+$/.test(pointer) && !!knownField(pointer)

const READS: Record<ParticleFieldReads, string> = {
  constant: 'The game accepts a plain number here.',
  loop: 'Read once, when the emitter starts a loop.',
  emit: 'Read while the emitter runs.',
  rate: 'Read after each emitter update.',
  lifetime: 'Read before particle creation expressions run.',
  birth: 'Read once, at birth.',
  frame: 'Read every frame.'
}
/** When the game reads the field, in one sentence. */
export const particleFieldReads = (field: ParticleField): string => READS[field.reads]

/** Why a kind does nothing useful in this field, or `null` when it is allowed. */
export function particleKindRefusal(field: ParticleField, kind: ParticleValueKind): string | null {
  if (kind === 'fixed') return null
  if (field.reads === 'constant') return READS.constant
  if (kind === 'molang') return null
  if (field.condition) return 'This is a condition, so it needs a number or Molang.'
  if (kind === 'life' && field.reads !== 'frame')
    return field.reads === 'birth' || field.reads === 'lifetime'
      ? 'Read once, at birth, so it cannot change over life.'
      : 'Read by the emitter, before a particle has a life.'
  return null
}

/**
 * The effect as a recipe that follows a particle's life. Each section owns a
 * fixed set of components, so every component Bedrock knows has one place.
 */
export type ParticleSectionId =
  | 'emit'
  | 'shape'
  | 'motion'
  | 'look'
  | 'color'
  | 'collision'
  | 'end'
  | 'events'

/** An effect has one rate, one emitter lifetime and one shape at a time. */
export type ParticleChoiceId = 'rate' | 'duration' | 'shape'

type ParticleChoiceOption = {
  id: string
  label: string
  /** Component name without the `minecraft:` prefix. */
  component: string
  /** Keys the component supports; others are dropped when switching to it. */
  keys: readonly string[]
  /** Body for a new component, and values for missing keys on a switch. */
  seed: Record<string, unknown>
}

/** An optional part of a section, offered in its Add menu until it is authored. */
export type ParticleSetting = {
  id: string
  label: string
  component: string
  /** Key inside the component; absent when the setting is the component itself. */
  key?: string
  seed: unknown
  /** Another component the game needs for this one to do anything. */
  needs?: string
}

export type ParticleSectionDefinition = {
  id: ParticleSectionId
  label: string
  icon: string
  /** Components owned besides the choices, without the namespace. */
  components: readonly string[]
  choices: readonly ParticleChoiceId[]
  settings: readonly ParticleSetting[]
}

const SHAPE_DIRECTION = 'outwards'

export const PARTICLE_CHOICES: Readonly<Record<ParticleChoiceId, readonly ParticleChoiceOption[]>> =
  {
    rate: [
      {
        id: 'steady',
        label: 'Steady',
        component: 'emitter_rate_steady',
        keys: ['spawn_rate', 'max_particles'],
        seed: { spawn_rate: 10, max_particles: 50 }
      },
      {
        id: 'instant',
        label: 'Burst',
        component: 'emitter_rate_instant',
        keys: ['num_particles'],
        seed: { num_particles: 20 }
      },
      {
        id: 'manual',
        label: 'Game',
        component: 'emitter_rate_manual',
        keys: ['max_particles'],
        seed: { max_particles: 50 }
      }
    ],
    duration: [
      {
        id: 'looping',
        label: 'Loop',
        component: 'emitter_lifetime_looping',
        keys: ['active_time', 'sleep_time'],
        seed: { active_time: 1 }
      },
      {
        id: 'once',
        label: 'Once',
        component: 'emitter_lifetime_once',
        keys: ['active_time'],
        seed: { active_time: 1 }
      },
      {
        id: 'expression',
        label: 'Condition',
        component: 'emitter_lifetime_expression',
        keys: ['activation_expression', 'expiration_expression'],
        seed: { activation_expression: 1, expiration_expression: 0 }
      }
    ],
    shape: [
      {
        id: 'point',
        label: 'Point',
        component: 'emitter_shape_point',
        keys: ['offset', 'direction'],
        seed: {}
      },
      {
        id: 'sphere',
        label: 'Sphere',
        component: 'emitter_shape_sphere',
        keys: ['offset', 'radius', 'surface_only', 'direction'],
        seed: { radius: 0.5, direction: SHAPE_DIRECTION }
      },
      {
        id: 'box',
        label: 'Box',
        component: 'emitter_shape_box',
        keys: ['offset', 'half_dimensions', 'surface_only', 'direction'],
        seed: { half_dimensions: [0.5, 0.5, 0.5], direction: SHAPE_DIRECTION }
      },
      {
        id: 'disc',
        label: 'Disc',
        component: 'emitter_shape_disc',
        keys: ['offset', 'radius', 'plane_normal', 'surface_only', 'direction'],
        seed: { radius: 0.5, plane_normal: 'y', direction: SHAPE_DIRECTION }
      },
      {
        id: 'entity_aabb',
        label: 'Entity bounds',
        component: 'emitter_shape_entity_aabb',
        keys: ['surface_only', 'direction'],
        seed: { direction: SHAPE_DIRECTION }
      },
      {
        id: 'custom',
        label: 'Custom',
        component: 'emitter_shape_custom',
        keys: ['offset', 'direction'],
        seed: { offset: [0, 0, 0], direction: [0, 1, 0] }
      }
    ]
  }

const PHYSICS = 'particle_motion_dynamic'
const PATH = 'particle_motion_parametric'

export const PARTICLE_SECTIONS: readonly ParticleSectionDefinition[] = [
  {
    id: 'emit',
    label: 'Emit',
    icon: 'sparkles',
    components: ['emitter_initialization', 'particle_initialization'],
    choices: ['rate', 'duration'],
    settings: [
      setting('Emitter setup code', 'emitter_initialization', 'creation_expression', ''),
      setting('Emitter update code', 'emitter_initialization', 'per_update_expression', ''),
      setting('Particle setup code', 'particle_initialization', 'creation_expression', ''),
      setting('Particle update code', 'particle_initialization', 'per_update_expression', ''),
      setting('Particle render code', 'particle_initialization', 'per_render_expression', '')
    ]
  },
  {
    id: 'shape',
    label: 'Shape',
    icon: 'shapes',
    components: [],
    choices: ['shape'],
    settings: []
  },
  {
    id: 'motion',
    label: 'Motion',
    icon: 'move',
    components: [
      'particle_initial_speed',
      'particle_initial_spin',
      PHYSICS,
      PATH,
      'emitter_local_space'
    ],
    choices: [],
    settings: [
      { ...setting('Start speed', 'particle_initial_speed', undefined, 1), needs: PHYSICS },
      setting('Acceleration', PHYSICS, 'linear_acceleration', [0, 0, 0]),
      setting('Drag', PHYSICS, 'linear_drag_coefficient', 0),
      setting('Start rotation', 'particle_initial_spin', 'rotation', 0),
      { ...setting('Spin', 'particle_initial_spin', 'rotation_rate', 0), needs: PHYSICS },
      setting('Spin acceleration', PHYSICS, 'rotation_acceleration', 0),
      setting('Spin drag', PHYSICS, 'rotation_drag_coefficient', 0),
      setting('Path', PATH, 'relative_position', [0, 0, 0]),
      setting('Path direction', PATH, 'direction', [0, 1, 0]),
      setting('Path rotation', PATH, 'rotation', 0),
      setting('Follow the emitter', 'emitter_local_space', undefined, {
        position: true,
        rotation: false
      })
    ]
  },
  {
    id: 'look',
    label: 'Look',
    icon: 'image',
    components: ['particle_appearance_billboard'],
    choices: [],
    settings: []
  },
  {
    id: 'color',
    label: 'Color and light',
    icon: 'palette',
    components: ['particle_appearance_tinting', 'particle_appearance_lighting'],
    choices: [],
    settings: [
      setting('Color', 'particle_appearance_tinting', undefined, { color: [1, 1, 1, 1] }),
      setting('World light', 'particle_appearance_lighting', undefined, {})
    ]
  },
  {
    id: 'collision',
    label: 'Collision',
    icon: 'box-select',
    components: ['particle_motion_collision'],
    choices: [],
    settings: [
      setting('Collision', 'particle_motion_collision', undefined, {
        collision_radius: 0.1,
        coefficient_of_restitution: 0.3,
        collision_drag: 0
      })
    ]
  },
  {
    id: 'end',
    label: 'End',
    icon: 'hourglass',
    components: [
      'particle_lifetime_expression',
      'particle_expire_if_in_blocks',
      'particle_expire_if_not_in_blocks',
      'particle_kill_plane'
    ],
    choices: [],
    settings: [
      setting('Lifetime', 'particle_lifetime_expression', 'max_lifetime', 1),
      setting('End condition', 'particle_lifetime_expression', 'expiration_expression', 0),
      setting('Ends inside blocks', 'particle_expire_if_in_blocks', undefined, []),
      setting('Ends outside blocks', 'particle_expire_if_not_in_blocks', undefined, []),
      setting('Kill plane', 'particle_kill_plane', undefined, [0, 1, 0, 0])
    ]
  },
  {
    id: 'events',
    label: 'Events',
    icon: 'zap',
    components: ['emitter_lifetime_events', 'particle_lifetime_events'],
    choices: [],
    settings: []
  }
]

function setting(
  label: string,
  component: string,
  key: string | undefined,
  seed: unknown
): ParticleSetting {
  return { id: key ? `${component}/${key}` : component, label, component, key, seed }
}

export function particleSection(id: ParticleSectionId): ParticleSectionDefinition {
  return PARTICLE_SECTIONS.find(section => section.id === id)!
}

export function particleSetting(id: string): ParticleSetting | undefined {
  for (const section of PARTICLE_SECTIONS) {
    const found = section.settings.find(entry => entry.id === id)
    if (found) return found
  }
  return undefined
}

export function particleComponentPointer(component: string, child?: string): string {
  return `/particle_effect/components/minecraft:${component}${child ? `/${child}` : ''}`
}

export function particleSettingPointer(setting: ParticleSetting): string {
  return particleComponentPointer(setting.component, setting.key)
}

/** The section owning a component (`emitter_shape_box` → `shape`), with or without namespace. */
export function particleSectionOfComponent(component: string): ParticleSectionId | null {
  const name = component.replace(/^minecraft:/, '')
  const owner = PARTICLE_SECTIONS.find(
    section =>
      section.components.includes(name) ||
      section.choices.some(choice =>
        PARTICLE_CHOICES[choice].some(option => option.component === name)
      )
  )
  return owner?.id ?? null
}

/** The section a JSON Pointer into the effect belongs to, if any. */
export function particleSectionOfPointer(pointer: string): ParticleSectionId | null {
  if (pointer.startsWith('/particle_effect/description/basic_render_parameters')) return 'look'
  if (pointer.startsWith('/particle_effect/events')) return 'events'
  const match = /^\/particle_effect\/components\/([^/]+)/.exec(pointer)
  return match ? particleSectionOfComponent(match[1]!) : null
}

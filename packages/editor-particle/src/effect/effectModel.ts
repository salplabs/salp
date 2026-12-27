import { normalizeMolangExpressions } from '@salpland/molang/json'
import { particleField } from './fields'
import {
  PARTICLE_CHOICES,
  PARTICLE_SECTIONS,
  particleComponentPointer,
  particleSectionOfComponent,
  type ParticleChoiceId,
  type ParticleSectionDefinition,
  type ParticleSectionId
} from './recipe'
import {
  formatParticleValue,
  particleCurveName,
  particleValueContext,
  readParticleValue
} from './values'

type ParticleSectionState = {
  id: ParticleSectionId
  label: string
  icon: string
  /** At least one owned component is authored. */
  present: boolean
  /** One line describing what the section does, readable while it is closed. */
  summary: string
}

type ParticleEventAction =
  | { kind: 'particle'; effect: string; type: string }
  | { kind: 'sound'; sound: string }
  | { kind: 'expression'; expression: string }

export type ParticleEventTrigger = {
  owner: 'emitter' | 'particle'
  when: 'creation' | 'expiration' | 'timeline' | 'distance' | 'loopingDistance' | 'collision'
  /** Seconds for timelines, blocks for distances, minimum speed for collisions. */
  at: number | null
}

export type ParticleEventState = {
  name: string
  /** Declared under `particle_effect/events`; referenced-only events are problems. */
  defined: boolean
  actions: ParticleEventAction[]
  triggers: ParticleEventTrigger[]
}

type ParticleCurveState = {
  /** Authored key, usually `variable.<name>`. */
  key: string
  name: string
  type: string
  input: string | null
  nodeCount: number
}

type ParticleEffect = {
  identifier: string | null
  material: string | null
  texture: string | null
  sections: ParticleSectionState[]
  /** The authored option of each choice, or `null` when the game's default applies. */
  choices: Record<ParticleChoiceId, string | null>
  curves: ParticleCurveState[]
  /** Sorted by name. */
  events: ParticleEventState[]
  /** Sorted, distinct identifiers of effects this one spawns through events. */
  chains: string[]
  /** Components no section owns, preserved untouched. */
  unknownComponents: string[]
}

type Json = Record<string, unknown>

const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {}
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null
const names = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter(
    (entry): entry is string => typeof entry === 'string' && !!entry.trim()
  )

/** Read an effect for the studio. `source` is the parsed particle JSON. */
export function readParticleEffect(source: unknown): ParticleEffect {
  const effect = object(object(normalizeMolangExpressions(source)).particle_effect)
  const description = object(effect.description)
  const render = object(description.basic_render_parameters)
  const components = object(effect.components)
  const component = (name: string): unknown => components[`minecraft:${name}`]
  const has = (name: string) => `minecraft:${name}` in components

  const curves = readCurves(object(effect.curves))
  const context = particleValueContext({ particle_effect: effect })
  const value: Describe = (name, key, index) => {
    const pointer = particleComponentPointer(name, key)
    const field = particleField(pointer)
    let authored = component(name)
    if (key) authored = object(authored)[key]
    if (index !== undefined) authored = Array.isArray(authored) ? authored[index] : undefined
    return formatParticleValue(
      readParticleValue(authored ?? field.fallback, context, field.reads),
      field.unit
    )
  }
  const choices = {
    rate: chosen('rate', has),
    duration: chosen('duration', has),
    shape: chosen('shape', has)
  }
  const sections = PARTICLE_SECTIONS.map(definition => ({
    id: definition.id,
    label: definition.label,
    icon: definition.icon,
    present: isPresent(definition, choices, has),
    summary: summarize(definition.id, choices, component, value)
  }))

  const events = readEvents(object(effect.events), component)
  const chains = [
    ...new Set(
      events.flatMap(event =>
        event.actions.flatMap(action => (action.kind === 'particle' ? [action.effect] : []))
      )
    )
  ].sort()

  return {
    identifier: text(description.identifier),
    material: text(render.material),
    texture: text(render.texture),
    sections,
    choices,
    curves,
    events,
    chains,
    unknownComponents: Object.keys(components)
      .filter(key => !particleSectionOfComponent(key))
      .sort()
  }
}

/** Format one component value; `key` and `index` reach into it. */
type Describe = (component: string, key?: string, index?: number) => string

const chosen = (choice: ParticleChoiceId, has: (name: string) => boolean): string | null =>
  PARTICLE_CHOICES[choice].find(option => has(option.component))?.id ?? null

const isPresent = (
  definition: ParticleSectionDefinition,
  choices: ParticleEffect['choices'],
  has: (name: string) => boolean
) => definition.components.some(has) || definition.choices.some(choice => choices[choice] !== null)

const FACING: Record<string, string> = {
  rotate_y: 'upright',
  lookat_y: 'upright',
  lookat_direction: 'along its path',
  direction_x: 'along its path',
  direction_y: 'along its path',
  direction_z: 'along its path',
  emitter_transform_xy: 'fixed to the emitter',
  emitter_transform_xz: 'fixed to the emitter',
  emitter_transform_yz: 'fixed to the emitter'
}

/** A direction in words when it follows one axis. */
function describeDirection(direction: unknown, fallback: string): string {
  if (direction === 'inwards' || direction === 'outwards') return direction
  if (!Array.isArray(direction)) return fallback
  const [x, y, z] = direction.map(Number)
  if (![x, y, z].every(Number.isFinite)) return 'custom direction'
  if (!x && !z) return y! > 0 ? 'upward' : y! < 0 ? 'downward' : 'no direction'
  return y ? 'angled' : 'sideways'
}

function summarize(
  id: ParticleSectionId,
  choices: ParticleEffect['choices'],
  component: (name: string) => unknown,
  value: Describe
): string {
  const parts: string[] = []
  switch (id) {
    case 'emit': {
      if (choices.rate === 'steady')
        parts.push(phrase('', 'Rate', value('emitter_rate_steady', 'spawn_rate')))
      else if (choices.rate === 'instant')
        parts.push(
          phrase('Burst of', 'Burst sized', value('emitter_rate_instant', 'num_particles'))
        )
      else if (choices.rate === 'manual') parts.push('By the game')
      if (choices.duration === 'looping')
        parts.push(
          object(component('emitter_lifetime_looping')).sleep_time
            ? `${value('emitter_lifetime_looping', 'active_time')} on, ${value('emitter_lifetime_looping', 'sleep_time')} off`
            : `loops every ${value('emitter_lifetime_looping', 'active_time')}`
        )
      else if (choices.duration === 'once')
        parts.push(phrase('once for', 'once, timed', value('emitter_lifetime_once', 'active_time')))
      else if (choices.duration === 'expression') parts.push('while a condition holds')
      return parts.join(', ') || 'Nothing emits'
    }
    case 'shape': {
      const shape = choices.shape
      if (!shape) return 'Point'
      const name = `emitter_shape_${shape}`
      const body = object(component(name))
      const surface = body.surface_only === true
      if (shape === 'sphere' || shape === 'disc') {
        parts.push(
          shape === 'disc' ? (surface ? 'Ring' : 'Disc') : surface ? 'Hollow sphere' : 'Sphere'
        )
        parts.push(`radius ${value(name, 'radius')}`)
      } else if (shape === 'box') {
        parts.push(surface ? 'Hollow box' : 'Box')
        parts.push([0, 1, 2].map(axis => value(name, 'half_dimensions', axis)).join(' × '))
      } else if (shape === 'entity_aabb') parts.push(surface ? 'Entity surface' : 'Entity bounds')
      else parts.push(shape === 'custom' ? 'Custom' : 'Point')
      const implied = shape === 'point' || shape === 'custom' ? '' : 'outwards'
      const direction = describeDirection(body.direction, implied)
      if (direction) parts.push(direction)
      return parts.join(', ')
    }
    case 'motion': {
      const speed = component('particle_initial_speed')
      if (Array.isArray(speed)) parts.push('Directed speed')
      else if (speed !== undefined) parts.push(`Speed ${value('particle_initial_speed')}`)
      const physics = object(component('particle_motion_dynamic'))
      const acceleration = physics.linear_acceleration
      if (Array.isArray(acceleration) && acceleration.some(entry => entry !== 0)) {
        const up = Number(acceleration[1])
        const vertical = Number(acceleration[0]) === 0 && Number(acceleration[2]) === 0
        parts.push(vertical && up < 0 ? 'falls' : vertical && up > 0 ? 'rises' : 'accelerates')
      }
      if (physics.linear_drag_coefficient) parts.push('slows down')
      const spin = object(component('particle_initial_spin'))
      if (spin.rotation_rate || physics.rotation_acceleration) parts.push('spins')
      const path = object(component('particle_motion_parametric'))
      if (path.relative_position !== undefined) parts.push('follows a path')
      else if (path.rotation !== undefined) parts.push('turns by formula')
      const local = object(component('emitter_local_space'))
      if (local.position === true) parts.push('stays with the emitter')
      return sentence(parts) || 'Still'
    }
    case 'look': {
      const billboard = object(component('particle_appearance_billboard'))
      if (Array.isArray(billboard.size)) {
        const width = value('particle_appearance_billboard', 'size', 0)
        const height = value('particle_appearance_billboard', 'size', 1)
        parts.push(`Size ${width === height ? width : `${width} × ${height}`}`)
      }
      if (object(billboard.uv).flipbook) parts.push('flipbook')
      const facing = FACING[String(billboard.facing_camera_mode)]
      if (facing) parts.push(facing)
      return sentence(parts) || 'Default sprite'
    }
    case 'color': {
      const color = object(component('particle_appearance_tinting')).color
      if (Array.isArray(color)) {
        const plain = color.every(entry => entry === 1)
        const fades =
          value('particle_appearance_tinting', 'color', 3).includes('→') && color.length > 3
        parts.push(plain ? 'White' : fades ? 'tinted, fades' : 'tinted')
      } else if (typeof color === 'string') parts.push(color)
      else if (object(color).gradient) parts.push('gradient')
      if (component('particle_appearance_lighting') !== undefined) parts.push('lit by the world')
      return sentence(parts) || 'Sprite colors'
    }
    case 'collision': {
      const body = component('particle_motion_collision')
      if (body === undefined) return 'Off'
      const bounce = object(body).coefficient_of_restitution
      parts.push(
        bounce ? `Bounce ${value('particle_motion_collision', 'coefficient_of_restitution')}` : 'On'
      )
      if (object(body).expire_on_contact === true) parts.push('ends on contact')
      return parts.join(', ')
    }
    case 'end': {
      const lifetime = object(component('particle_lifetime_expression'))
      if (lifetime.max_lifetime !== undefined)
        parts.push(
          phrase('After', 'Lifetime', value('particle_lifetime_expression', 'max_lifetime'))
        )
      if (lifetime.expiration_expression) parts.push('on a condition')
      if (
        component('particle_expire_if_in_blocks') ||
        component('particle_expire_if_not_in_blocks')
      )
        parts.push('by block')
      if (component('particle_kill_plane')) parts.push('at a plane')
      return sentence(parts) || 'After 1s'
    }
    case 'events': {
      const events = readEvents({}, component)
      const count = events.reduce((sum, event) => sum + event.triggers.length, 0)
      return count ? `${count} trigger${count === 1 ? '' : 's'}` : 'None'
    }
  }
}

/** Join words and a value, with other words when the value is a formula rather than a number. */
const phrase = (words: string, formula: string, value: string) =>
  `${/^(?:from|by) /.test(value) ? formula : words} ${value}`.trim()

const sentence = (parts: readonly string[]) => {
  const text = parts.join(', ')
  return text && text[0]!.toUpperCase() + text.slice(1)
}

function readCurves(curves: Json): ParticleCurveState[] {
  return Object.entries(curves)
    .map(([key, raw]) => {
      const curve = object(raw)
      const nodes = curve.nodes
      return {
        key,
        name: particleCurveName(key),
        type: text(curve.type) ?? 'linear',
        input: text(curve.input) ?? (typeof curve.input === 'number' ? String(curve.input) : null),
        nodeCount: Array.isArray(nodes) ? nodes.length : Object.keys(object(nodes)).length
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

function readActions(raw: unknown, into: ParticleEventAction[]) {
  if (Array.isArray(raw)) {
    for (const entry of raw) readActions(entry, into)
    return
  }
  const node = object(raw)
  const particle = object(node.particle_effect)
  const effect = text(particle.effect)
  if (effect) into.push({ kind: 'particle', effect, type: text(particle.type) ?? 'emitter' })
  const sound = text(object(node.sound_effect).event_name)
  if (sound) into.push({ kind: 'sound', sound })
  const expression = text(node.expression)
  if (expression) into.push({ kind: 'expression', expression })
  if (node.sequence !== undefined) readActions(node.sequence, into)
  if (node.randomize !== undefined) readActions(node.randomize, into)
}

function readEvents(definitions: Json, component: (name: string) => unknown): ParticleEventState[] {
  const triggers: Array<{ name: string; trigger: ParticleEventTrigger }> = []
  const add = (
    owner: ParticleEventTrigger['owner'],
    when: ParticleEventTrigger['when'],
    raw: unknown,
    at: number | null = null
  ) => {
    for (const name of names(raw)) triggers.push({ name, trigger: { owner, when, at } })
  }
  const keyed = (
    owner: ParticleEventTrigger['owner'],
    when: ParticleEventTrigger['when'],
    map: unknown
  ) => {
    for (const [key, raw] of Object.entries(object(map))) {
      const at = Number(key)
      add(owner, when, raw, Number.isFinite(at) ? at : null)
    }
  }
  for (const owner of ['emitter', 'particle'] as const) {
    const lifetime = object(component(`${owner}_lifetime_events`))
    add(owner, 'creation', lifetime.creation_event)
    add(owner, 'expiration', lifetime.expiration_event)
    keyed(owner, 'timeline', lifetime.timeline)
    keyed(owner, 'distance', lifetime.travel_distance_events)
    if (owner === 'emitter')
      for (const entry of Array.isArray(lifetime.looping_travel_distance_events)
        ? lifetime.looping_travel_distance_events
        : []) {
        const loop = object(entry)
        const distance = Number(loop.distance)
        add(owner, 'loopingDistance', loop.effects, Number.isFinite(distance) ? distance : null)
      }
  }
  const collision = object(component('particle_motion_collision')).events
  for (const entry of Array.isArray(collision) ? collision : collision ? [collision] : []) {
    const record = object(entry)
    const minSpeed = Number(record.min_speed)
    add('particle', 'collision', record.event, Number.isFinite(minSpeed) ? minSpeed : null)
  }

  const allNames = [...new Set([...Object.keys(definitions), ...triggers.map(entry => entry.name)])]
  return allNames.sort().map(name => {
    const actions: ParticleEventAction[] = []
    if (name in definitions) readActions(definitions[name], actions)
    return {
      name,
      defined: name in definitions,
      actions,
      triggers: triggers.filter(entry => entry.name === name).map(entry => entry.trigger)
    }
  })
}

import type { ParticleDiagnostic, ParticleDocument, Vec3 } from './types'
import { normalizeMolangExpressions } from '@salplabs/molang/json'

export type ParticleExpression = string | number
export type ParticleExpressionVec2 = [ParticleExpression, ParticleExpression]
export type ParticleExpressionVec3 = [ParticleExpression, ParticleExpression, ParticleExpression]
export type ParticleExpressionVec4 = [
  ParticleExpression,
  ParticleExpression,
  ParticleExpression,
  ParticleExpression
]
export type ParticleColor =
  | string
  | ParticleExpression[]
  | {
      gradient: unknown
      interpolant?: ParticleExpression
    }

export type ParticleConfig = {
  path?: string
  identifier?: string
  texture?: string
  material: string
  facing: string
  directionMode: 'derive_from_velocity' | 'custom_direction'
  directionMinSpeed: string
  directionCustom: ParticleExpressionVec3
  size: ParticleExpressionVec2
  lifetime: string
  rate: string
  amount: string
  maximum: string
  activeTime: string
  sleepTime: string
  activation: string
  expiration: string
  particleExpiration: string
  killPlane?: ParticleExpressionVec4
  expireInBlocks: string[]
  expireNotInBlocks: string[]
  collision?: {
    enabled: string
    drag: string
    restitution: string
    radius: string
    expireOnContact: boolean
    events: string[]
    eventDefinitions: Array<{ event: string; minSpeed: string }>
  }
  lighting: boolean
  rateMode: 'steady' | 'instant' | 'manual'
  lifetimeMode: 'once' | 'looping' | 'expression'
  shape: 'point' | 'box' | 'sphere' | 'disc' | 'entity_aabb' | 'custom'
  shapeOffset: ParticleExpressionVec3
  shapeRadius: string
  shapeHalfDimensions: ParticleExpressionVec3
  shapePlaneNormal: ParticleExpressionVec3
  shapeSurfaceOnly: boolean
  direction: 'inwards' | 'outwards' | 'direction'
  directionVector: ParticleExpressionVec3
  speed: string
  speedVector?: ParticleExpressionVec3
  motion: 'dynamic' | 'parametric' | 'static'
  acceleration: ParticleExpressionVec3
  drag: string
  rotationAcceleration: string
  rotationDrag: string
  parametricPosition: ParticleExpressionVec3
  parametricDirection?: ParticleExpressionVec3
  parametricRotation?: string
  initialRotation: string
  rotationRate: string
  color: ParticleColor
  textureMode: 'static' | 'animated' | 'full'
  textureUvEnabled: boolean
  textureUv: ParticleExpressionVec2
  textureUvSize: ParticleExpressionVec2
  textureSize: ParticleExpressionVec2
  textureSizeFromImage: [boolean, boolean]
  flipbookBaseUv: ParticleExpressionVec2
  flipbookSizeUv: ParticleExpressionVec2
  flipbookStepUv: ParticleExpressionVec2
  flipbookFps: number
  flipbookMaxFrame: string
  flipbookLoop: boolean
  flipbookStretchToLifetime: boolean
  emitterCreationExpressions: string[]
  emitterUpdateExpressions: string[]
  particleCreationExpressions: string[]
  particleUpdateExpressions: string[]
  particleRenderExpressions: string[]
  emitterCreationEvents: string[]
  emitterExpirationEvents: string[]
  particleCreationEvents: string[]
  particleExpirationEvents: string[]
  emitterTimeline: Record<string, unknown>
  emitterTravelDistanceEvents: Record<string, unknown>
  loopingEmitterTravelDistanceEvents: Array<{ distance: string; events: string[] }>
  particleTimeline: Record<string, unknown>
  travelDistanceEvents: Record<string, unknown>
  emitterLocalSpace: {
    position: boolean
    rotation: boolean
    velocity: boolean
  }
  curves: Record<string, unknown>
  events: Record<string, unknown>
  diagnostics: ParticleDiagnostic[]
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

const components = (source: Record<string, unknown>) =>
  record(record(source.particle_effect).components)

const rawComponent = (source: Record<string, unknown>, name: string): unknown =>
  components(source)[`minecraft:${name}`]

const component = (source: Record<string, unknown>, name: string) =>
  record(rawComponent(source, name))

const expression = (value: unknown, fallback = '0'): string => {
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  const object = record(value)
  if ('expression' in object) return expression(object.expression, fallback)
  if ('value' in object) return expression(object.value, fallback)
  return fallback
}

const expressionList = (value: unknown): string[] => {
  if (typeof value !== 'string' && typeof value !== 'number' && !record(value).expression) return []
  // A semicolon may be inside a loop, block or string. Let Molang parse the program.
  const source = expression(value).trim()
  return source ? [source] : []
}

const stringList = (value: unknown): string[] => {
  if (Array.isArray(value))
    return value.filter(
      (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0
    )
  return typeof value === 'string' && value.trim().length > 0 ? [value.trim()] : []
}

const eventNames = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(entry => {
      if (typeof entry === 'string') return [entry]
      const object = record(entry)
      return typeof object.event === 'string' ? [object.event] : []
    })
  }
  if (typeof value === 'string') return [value]
  const object = record(value)
  return typeof object.event === 'string' ? [object.event] : []
}

const collisionEvents = (value: unknown): Array<{ event: string; minSpeed: string }> => {
  const entries = Array.isArray(value) ? value : [value]
  return entries.flatMap(entry => {
    if (typeof entry === 'string' && entry.trim()) return [{ event: entry, minSpeed: '2' }]
    const object = record(entry)
    if (typeof object.event !== 'string' || object.event.trim().length === 0) return []
    return [
      {
        event: object.event,
        minSpeed: expression(object.min_speed ?? object.minSpeed, '2')
      }
    ]
  })
}

const vector = (value: unknown, fallback: Vec3 = [0, 0, 0]): ParticleExpressionVec3 => {
  if (!Array.isArray(value)) return [...fallback] as ParticleExpressionVec3
  return [0, 1, 2].map(index =>
    expression(value[index], String(fallback[index]))
  ) as ParticleExpressionVec3
}

const vector2 = (
  value: unknown,
  fallback: ParticleExpressionVec2 = [0, 0]
): ParticleExpressionVec2 => {
  if (!Array.isArray(value)) return [...fallback] as ParticleExpressionVec2
  return [0, 1].map(index =>
    expression(value[index], String(fallback[index]))
  ) as ParticleExpressionVec2
}

const numericVector = (value: unknown, fallback: Vec3): Vec3 => {
  if (typeof value === 'string') {
    const axis = value.toLowerCase()
    if (axis === 'x') return [1, 0, 0]
    if (axis === 'y') return [0, 1, 0]
    if (axis === 'z') return [0, 0, 1]
  }
  if (!Array.isArray(value)) return [...fallback] as Vec3
  return [0, 1, 2].map(index => Number(value[index]) || 0) as Vec3
}

const expressionVector = (value: unknown, fallback: Vec3): ParticleExpressionVec3 => {
  if (typeof value === 'string') {
    const axis = value.toLowerCase()
    if (axis === 'x') return ['1', '0', '0']
    if (axis === 'y') return ['0', '1', '0']
    if (axis === 'z') return ['0', '0', '1']
  }
  if (!Array.isArray(value)) return [...fallback] as ParticleExpressionVec3
  return [0, 1, 2].map(index => {
    const entry = value[index]
    return typeof entry === 'string' || typeof entry === 'number' ? entry : fallback[index]
  }) as ParticleExpressionVec3
}

const booleanValue = (value: unknown, fallback = false): boolean =>
  typeof value === 'boolean' ? value : fallback

const has = (source: Record<string, unknown>, name: string) =>
  Object.prototype.hasOwnProperty.call(components(source), `minecraft:${name}`)

const shapeDirection = (
  value: unknown
): {
  direction: ParticleConfig['direction']
  vector: ParticleExpressionVec3
} => {
  if (value === 'inwards' || value === 'outwards')
    return { direction: value, vector: ['0', '0', '0'] }
  if (Array.isArray(value)) return { direction: 'direction', vector: vector(value, [0, 1, 0]) }
  // Bedrock derives the direction from the sampled shape position unless a
  // custom direction is explicitly supplied. A point/entity AABB without a
  // direction therefore remains a zero vector until a speed component is
  // applied (there is no implicit world-up direction).
  return { direction: 'outwards', vector: ['0', '0', '0'] }
}

const expressionVector4 = (value: unknown): ParticleExpressionVec4 | undefined => {
  if (!Array.isArray(value)) return undefined
  return [0, 1, 2, 3].map(index => expression(value[index], '0')) as ParticleExpressionVec4
}

const eventTimeline = (value: unknown): Record<string, unknown> => {
  const object = record(value)
  return record(object.timeline)
}

const blockNames = (value: unknown): string[] => {
  if (Array.isArray(value)) return stringList(value)
  const object = record(value)
  return stringList(
    object.block_names ?? object.blocks ?? object.block_types ?? object.blocks_to_expire
  )
}

const shapePlaneNormal = (value: unknown): ParticleExpressionVec3 => {
  if (typeof value === 'string')
    return numericVector(value, [0, 1, 0]).map(String) as ParticleExpressionVec3
  if (Array.isArray(value)) return vector(value, [0, 1, 0])
  return ['0', '1', '0']
}

// Event effects often create many instances from the same source object. The
// normalized config is immutable from the runtime's point of view, so reuse it
// instead of walking the full Bedrock component tree for every child emitter.
const particleConfigCache = new WeakMap<object, ParticleConfig>()

export function parseParticleDocument(
  document: ParticleDocument | Record<string, unknown>
): ParticleConfig {
  const rawSource =
    'source' in document && document.source && typeof document.source === 'object'
      ? (document.source as Record<string, unknown>)
      : (document as Record<string, unknown>)
  const cached = particleConfigCache.get(rawSource)
  if (cached) return cached
  const source = normalizeMolangExpressions(rawSource)
  const effect = record(source.particle_effect)
  const description = record(effect.description)
  const basic = record(description.basic_render_parameters)
  const diagnostics: ParticleDiagnostic[] = []
  if (!source.particle_effect || typeof source.particle_effect !== 'object') {
    diagnostics.push({
      severity: 'error',
      code: 'invalid-particle-document',
      message: 'Missing particle_effect object.'
    })
  }

  const rateSteady = component(source, 'emitter_rate_steady')
  const rateInstant = component(source, 'emitter_rate_instant')
  const rateManual = component(source, 'emitter_rate_manual')
  const lifetimeOnce = component(source, 'emitter_lifetime_once')
  const lifetimeLooping = component(source, 'emitter_lifetime_looping')
  const lifetimeExpression = component(source, 'emitter_lifetime_expression')
  const emitterInitialization = component(source, 'emitter_initialization')
  const particleInitialization = component(source, 'particle_initialization')
  const shapeName = Object.keys(components(source))
    .find(key => key.startsWith('minecraft:emitter_shape_'))
    ?.replace('minecraft:emitter_shape_', '')
  const shape = shapeName ? component(source, `emitter_shape_${shapeName}`) : {}
  const dynamic = component(source, 'particle_motion_dynamic')
  const parametric = component(source, 'particle_motion_parametric')
  const billboard = component(source, 'particle_appearance_billboard')
  const tinting = component(source, 'particle_appearance_tinting')
  const localSpace = component(source, 'emitter_local_space')
  const billboardUv = record(billboard.uv)
  const flipbook = record(billboardUv.flipbook)
  const billboardDirection = record(billboard.direction)
  const hasTextureUv = Array.isArray(billboardUv.uv) && Array.isArray(billboardUv.uv_size)
  const direction = shapeDirection(shape.direction)
  const rawSpeed = rawComponent(source, 'particle_initial_speed')
  const speedVector = Array.isArray(rawSpeed)
    ? vector(rawSpeed)
    : Array.isArray(record(rawSpeed).value)
      ? vector(record(rawSpeed).value)
      : undefined
  const speed = speedVector ? '0' : expression(rawSpeed, expression(dynamic.linear_speed, '0'))
  const initialSpin = component(source, 'particle_initial_spin')
  const lifetimeParticle = component(source, 'particle_lifetime_expression')
  const lifetimeLegacy = component(source, 'particle_lifetime')
  const emitterLifetimeEvents = component(source, 'emitter_lifetime_events')
  const particleLifetimeEvents = component(source, 'particle_lifetime_events')
  const collision = component(source, 'particle_motion_collision')
  const expireInBlocks = rawComponent(source, 'particle_expire_if_in_blocks')
  const expireNotInBlocks = rawComponent(source, 'particle_expire_if_not_in_blocks')
  const killPlaneComponent = rawComponent(source, 'particle_kill_plane')
  const killPlaneRecord = record(killPlaneComponent)
  const killPlane =
    expressionVector4(
      Array.isArray(killPlaneComponent)
        ? killPlaneComponent
        : (killPlaneRecord.plane ?? killPlaneRecord.kill_plane ?? killPlaneRecord.value)
    ) ??
    ((killPlaneRecord.plane_normal ?? killPlaneRecord.normal) !== undefined
      ? ([
          expression(
            Array.isArray(killPlaneRecord.plane_normal)
              ? killPlaneRecord.plane_normal[0]
              : killPlaneRecord.normal,
            '0'
          ),
          expression(
            Array.isArray(killPlaneRecord.plane_normal) ? killPlaneRecord.plane_normal[1] : 0,
            '1'
          ),
          expression(
            Array.isArray(killPlaneRecord.plane_normal) ? killPlaneRecord.plane_normal[2] : 0,
            '0'
          ),
          expression(killPlaneRecord.plane_distance ?? killPlaneRecord.distance, '0')
        ] as ParticleExpressionVec4)
      : undefined)
  const particleTravelEvents = component(source, 'particle_travel_distance_events')
  const loopingTravelEvents = emitterLifetimeEvents.looping_travel_distance_events
  const parsedCollisionEvents = collisionEvents(collision.collision_event ?? collision.events)

  const config: ParticleConfig = {
    path: 'path' in document && typeof document.path === 'string' ? document.path : undefined,
    identifier: typeof description.identifier === 'string' ? description.identifier : undefined,
    texture: typeof basic.texture === 'string' ? basic.texture : undefined,
    material: typeof basic.material === 'string' ? basic.material : 'particles_alpha',
    facing: expression(billboard.facing_camera_mode, 'rotate_xyz'),
    // Bedrock content uses both spellings. `custom` is the spelling used by
    // the shipped particle files, while `custom_direction` is used by newer
    // tools and older Wintersky-compatible data.
    directionMode:
      billboardDirection.mode === 'custom' || billboardDirection.mode === 'custom_direction'
        ? 'custom_direction'
        : 'derive_from_velocity',
    directionMinSpeed: expression(billboardDirection.min_speed_threshold, '0.01'),
    directionCustom: expressionVector(billboardDirection.custom_direction, [0, 0, 1]),
    size: vector2(billboard.size, [0.2, 0.2]),
    lifetime: expression(lifetimeParticle.max_lifetime ?? lifetimeLegacy.max_lifetime, '1'),
    rate: expression(rateSteady.spawn_rate, '1'),
    amount: expression(rateInstant.num_particles, '10'),
    maximum: expression(rateSteady.max_particles ?? rateManual.max_particles, '50'),
    activeTime: expression(lifetimeOnce.active_time ?? lifetimeLooping.active_time, '10'),
    sleepTime: expression(lifetimeLooping.sleep_time, '0'),
    activation: expression(lifetimeExpression.activation_expression, '1'),
    expiration: expression(lifetimeExpression.expiration_expression, '0'),
    particleExpiration: expression(lifetimeParticle.expiration_expression, '0'),
    killPlane,
    expireInBlocks: blockNames(expireInBlocks),
    expireNotInBlocks: blockNames(expireNotInBlocks),
    collision: has(source, 'particle_motion_collision')
      ? {
          enabled: expression(collision.enabled, '1'),
          drag: expression(collision.collision_drag ?? collision.drag, '0'),
          restitution: expression(
            collision.coefficient_of_restitution ?? collision.restitution,
            '0'
          ),
          radius: expression(collision.collision_radius ?? collision.radius, '0'),
          expireOnContact: booleanValue(collision.expire_on_contact),
          events: parsedCollisionEvents.map(entry => entry.event),
          eventDefinitions: parsedCollisionEvents
        }
      : undefined,
    lighting: has(source, 'particle_appearance_lighting'),
    rateMode: has(source, 'emitter_rate_instant')
      ? 'instant'
      : has(source, 'emitter_rate_manual')
        ? 'manual'
        : 'steady',
    lifetimeMode: has(source, 'emitter_lifetime_expression')
      ? 'expression'
      : has(source, 'emitter_lifetime_once')
        ? 'once'
        : 'looping',
    shape:
      shapeName === 'box' ||
      shapeName === 'sphere' ||
      shapeName === 'disc' ||
      shapeName === 'entity_aabb' ||
      shapeName === 'custom'
        ? shapeName
        : 'point',
    shapeOffset: vector(shape.offset),
    shapeRadius: expression(shape.radius, '1'),
    shapeHalfDimensions: vector(shape.half_dimensions, [0.5, 0.5, 0.5]),
    shapePlaneNormal: shapePlaneNormal(shape.plane_normal),
    shapeSurfaceOnly: booleanValue(shape.surface_only),
    direction: direction.direction,
    directionVector: direction.vector,
    speed,
    speedVector,
    // With both components, parametric motion takes over only what it defines:
    // vanilla falling dust falls dynamically and spins along a formula.
    motion:
      has(source, 'particle_motion_parametric') &&
      !(parametric.relative_position === undefined && has(source, 'particle_motion_dynamic'))
        ? 'parametric'
        : has(source, 'particle_motion_dynamic')
          ? 'dynamic'
          : 'static',
    acceleration: vector(dynamic.linear_acceleration),
    drag: expression(dynamic.linear_drag_coefficient, '0'),
    rotationAcceleration: expression(dynamic.rotation_acceleration, '0'),
    rotationDrag: expression(dynamic.rotation_drag_coefficient, '0'),
    parametricPosition: vector(parametric.relative_position),
    parametricDirection: Array.isArray(parametric.direction)
      ? vector(parametric.direction)
      : undefined,
    parametricRotation:
      parametric.rotation === undefined ? undefined : expression(parametric.rotation, '0'),
    initialRotation: expression(initialSpin.rotation, '0'),
    rotationRate: expression(initialSpin.rotation_rate, '0'),
    color:
      typeof tinting.color === 'string' ||
      Array.isArray(tinting.color) ||
      (tinting.color && typeof tinting.color === 'object')
        ? (tinting.color as ParticleConfig['color'])
        : '#ffffff',
    textureMode: Object.prototype.hasOwnProperty.call(billboardUv, 'flipbook')
      ? 'animated'
      : hasTextureUv
        ? 'static'
        : 'full',
    textureUvEnabled: hasTextureUv,
    textureUv: vector2(billboardUv.uv, [0, 0]),
    textureUvSize: vector2(billboardUv.uv_size, [0, 0]),
    textureSize: vector2(
      [
        billboardUv.texture_width ?? billboardUv.texturewidth,
        billboardUv.texture_height ?? billboardUv.textureheight
      ],
      [1, 1]
    ),
    textureSizeFromImage: [
      billboardUv.texture_width === undefined && billboardUv.texturewidth === undefined,
      billboardUv.texture_height === undefined && billboardUv.textureheight === undefined
    ],
    flipbookBaseUv: vector2(flipbook.base_UV, [0, 0]),
    flipbookSizeUv: vector2(flipbook.size_UV, [0, 0]),
    flipbookStepUv: vector2(flipbook.step_UV, [0, 0]),
    flipbookFps: Math.max(0, Number(flipbook.frames_per_second) || 1),
    flipbookMaxFrame: expression(flipbook.max_frame, '1'),
    flipbookLoop: Boolean(flipbook.loop),
    flipbookStretchToLifetime: Boolean(flipbook.stretch_to_lifetime),
    emitterCreationExpressions: expressionList(emitterInitialization.creation_expression),
    emitterUpdateExpressions: expressionList(emitterInitialization.per_update_expression),
    particleCreationExpressions: expressionList(particleInitialization.creation_expression),
    particleUpdateExpressions: expressionList(particleInitialization.per_update_expression),
    particleRenderExpressions: expressionList(particleInitialization.per_render_expression),
    emitterCreationEvents: stringList(emitterLifetimeEvents.creation_event),
    emitterExpirationEvents: stringList(emitterLifetimeEvents.expiration_event),
    particleCreationEvents: stringList(particleLifetimeEvents.creation_event),
    particleExpirationEvents: stringList(particleLifetimeEvents.expiration_event),
    emitterTimeline: eventTimeline(emitterLifetimeEvents),
    emitterTravelDistanceEvents: record(emitterLifetimeEvents.travel_distance_events),
    loopingEmitterTravelDistanceEvents: Array.isArray(loopingTravelEvents)
      ? loopingTravelEvents.flatMap(entry => {
          const value = record(entry)
          const distance = value.distance
          return typeof distance === 'string' || typeof distance === 'number'
            ? [{ distance: String(distance), events: eventNames(value.effects ?? value.events) }]
            : []
        })
      : [],
    particleTimeline: eventTimeline(particleLifetimeEvents),
    travelDistanceEvents: record(
      particleTravelEvents.events ?? particleTravelEvents.timeline ?? particleTravelEvents
    ),
    emitterLocalSpace: {
      position: booleanValue(localSpace.position),
      rotation: booleanValue(localSpace.rotation),
      velocity: booleanValue(localSpace.velocity)
    },
    curves: record(effect.curves),
    events: record(effect.events),
    diagnostics
  }

  if (
    config.motion === 'static' &&
    Object.keys(parametric).length === 0 &&
    Object.keys(dynamic).length === 0
  ) {
    config.diagnostics.push({
      severity: 'info',
      code: 'static-motion',
      message: 'Particle uses static motion.'
    })
  }
  particleConfigCache.set(rawSource, config)
  return config
}

/** Inline sequences and random choices may be deeper than the JS call stack. */
export function visitEventRecords(
  events: unknown,
  visit: (event: Record<string, unknown>) => boolean | void
) {
  const pending = [events]
  const seen = new Set<object>()
  while (pending.length) {
    const value = pending.pop()
    if (!value || typeof value !== 'object' || seen.has(value)) continue
    seen.add(value)
    if (!Array.isArray(value) && visit(value as Record<string, unknown>)) return true
    const entries = Array.isArray(value) ? value : Object.values(value)
    for (let i = entries.length - 1; i >= 0; i--) pending.push(entries[i])
  }
  return false
}

/** @internal Per-particle update: curves, facing, kill plane, travel events, and collision. */
import { Quaternion, Vector3 } from '@salplabs/pyrosome/spatial'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '../units'
import { type CachedExpression, PARTICLE_MOLANG_SLOTS, number } from '../particleEvaluation'
import type { ParticleState } from '../arena'
import type { Vec3 } from '../types'
import type { ParticleEffectInstance } from '../emitter'
import { CurveType, curveType, sampleChainSegment, sampleEvenCurve } from '../particleCurve'

/** A keyed curve node; `value` is always evaluated, controls only when authored. */
type ResolvedCurveNode = {
  readonly input: number
  /** What the curve arrives at, and what it leaves from. */
  readonly leftValue: CachedExpression
  readonly rightValue: CachedExpression
  readonly leftSlope: CachedExpression
  readonly rightSlope: CachedExpression
}

/**
 * A curve resolved once per configuration: interpretation of the authored
 * type/input/node shapes happens here instead of per particle per frame.
 */
export type ResolvedCurve = {
  readonly key: string
  /** Pre-resolved slot index in `PARTICLE_MOLANG_SLOTS`, or `-1` for custom variables. */
  readonly slot: number
  readonly type: CurveType
  readonly input: CachedExpression
  readonly horizontalRange: CachedExpression
  /** Constant array nodes. */
  readonly staticValues?: readonly number[]
  /** Evaluated array nodes, in order. */
  readonly arrayNodes?: readonly CachedExpression[]
  /** Keyed nodes sorted by input. */
  readonly keyedNodes?: readonly ResolvedCurveNode[]
}

export type TravelDistanceEventEntry = {
  readonly distance: number
  readonly names: string[]
}

export function resolveTravelDistanceEvents(
  events: Record<string, unknown>
): TravelDistanceEventEntry[] {
  const entries: TravelDistanceEventEntry[] = []
  for (const [rawDistance, value] of Object.entries(events)) {
    const distance = Number(rawDistance)
    if (!Number.isFinite(distance)) continue
    const names = Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string')
      : typeof value === 'string'
        ? [value]
        : []
    if (names.length > 0) entries.push({ distance, names })
  }
  entries.sort((left, right) => left.distance - right.distance)
  return entries
}

export function normalizeBlockName(name: string): string {
  const lower = name.toLowerCase()
  return lower.startsWith('minecraft:') ? lower.slice(10) : lower
}

type Compile = (expression: string | number) => CachedExpression

function expressionOr(value: unknown, fallback: string | number): string | number {
  return typeof value === 'string' || typeof value === 'number' ? value : fallback
}

function nodeValueExpression(node: unknown): string | number {
  if (node && typeof node === 'object' && !Array.isArray(node))
    return expressionOr((node as Record<string, unknown>).value, 0)
  return expressionOr(node, 0)
}

export function resolveCurves(curves: Record<string, unknown>, compile: Compile): ResolvedCurve[] {
  return Object.entries(curves).map(([name, rawCurve]) => {
    const curve =
      rawCurve && typeof rawCurve === 'object' && !Array.isArray(rawCurve)
        ? (rawCurve as Record<string, unknown>)
        : {}
    const key = name.split('.').at(-1)?.toLowerCase() ?? name.toLowerCase()
    const resolved: {
      key: string
      slot: number
      type: CurveType
      input: CachedExpression
      horizontalRange: CachedExpression
      staticValues?: readonly number[]
      arrayNodes?: readonly CachedExpression[]
      keyedNodes?: readonly ResolvedCurveNode[]
    } = {
      key,
      slot: PARTICLE_MOLANG_SLOTS[`variable.${key}`] ?? -1,
      type: curveType(curve.type),
      input: compile(expressionOr(curve.input, 'variable.ParticleAge')),
      horizontalRange: compile(expressionOr(curve.horizontal_range, 1))
    }
    const nodes = curve.nodes
    if (Array.isArray(nodes) && nodes.length > 0) {
      if (nodes.every(node => typeof node === 'number' && Number.isFinite(node)))
        resolved.staticValues = [...(nodes as number[])]
      else resolved.arrayNodes = nodes.map(node => compile(nodeValueExpression(node)))
    } else if (nodes && typeof nodes === 'object') {
      resolved.keyedNodes = Object.entries(nodes)
        .map(([key, node]) => ({ input: Number(key), node }))
        .filter(entry => Number.isFinite(entry.input))
        .sort((left, right) => left.input - right.input)
        .map(({ input, node }) => {
          const object = node && typeof node === 'object' ? (node as Record<string, unknown>) : {}
          const value = nodeValueExpression(node)
          return {
            input,
            leftValue: compile(expressionOr(object.left_value, value)),
            rightValue: compile(expressionOr(object.right_value, value)),
            leftSlope: compile(expressionOr(object.left_slope ?? object.slope ?? 0, 0)),
            rightSlope: compile(expressionOr(object.right_slope ?? object.slope ?? 0, 0))
          }
        })
    }
    return resolved
  })
}

export function updateCurves(host: ParticleEffectInstance, particle: ParticleState) {
  const curves = host.resolvedCurves
  for (let index = 0; index < curves.length; index++) {
    const curve = curves[index]!
    const rawInput = host.evaluateCompiledParticle(particle, curve.input)
    const horizontalRange = Math.max(
      0.000001,
      host.evaluateCompiledParticle(particle, curve.horizontalRange)
    )
    const input = Math.max(
      0,
      Math.min(1, curve.type === CurveType.BezierChain ? rawInput : rawInput / horizontalRange)
    )
    host.setParticleVariableBySlot(
      particle,
      curve.key,
      curve.slot,
      evaluateCurve(host, particle, input, curve)
    )
  }
}

function evaluateCurve(
  host: ParticleEffectInstance,
  particle: ParticleState,
  input: number,
  curve: ResolvedCurve
) {
  const type = curve.type
  let values = curve.staticValues
  if (!values && curve.arrayNodes) {
    const nodes = curve.arrayNodes
    const scratch = host.curveScratchValues
    scratch.length = nodes.length
    for (let index = 0; index < nodes.length; index++)
      scratch[index] = host.evaluateCompiledParticle(particle, nodes[index]!)
    values = scratch
  }
  if (values) return sampleEvenCurve(type, values, input)

  const entries = curve.keyedNodes
  if (!entries) return input
  if (entries.length === 0) return input
  const first = entries[0]!
  const last = entries[entries.length - 1]!
  if (input <= first.input) return host.evaluateCompiledParticle(particle, first.rightValue)
  if (input >= last.input) return host.evaluateCompiledParticle(particle, last.leftValue)
  for (let index = 1; index < entries.length; index++) {
    const left = entries[index - 1]!
    const right = entries[index]!
    if (input <= right.input) {
      if (type === CurveType.BezierChain) {
        const span = Math.max(0.000001, right.input - left.input)
        const t = (input - left.input) / span
        return sampleChainSegment(
          t,
          span,
          host.evaluateCompiledParticle(particle, left.rightValue),
          host.evaluateCompiledParticle(particle, right.leftValue),
          host.evaluateCompiledParticle(particle, left.rightSlope),
          host.evaluateCompiledParticle(particle, right.leftSlope)
        )
      }
      const factor = (input - left.input) / Math.max(0.000001, right.input - left.input)
      const leftValue = host.evaluateCompiledParticle(particle, left.rightValue)
      const rightValue = host.evaluateCompiledParticle(particle, right.leftValue)
      return leftValue + (rightValue - leftValue) * factor
    }
  }
  return input
}

export function updateParticleOrientation(host: ParticleEffectInstance, particle: ParticleState) {
  const facing = host.facingMode
  const columns = host.arena.columns
  const slot = particle.slot
  if (facing === 'rotate_xyz') {
    host.spinQuaternion.setFromAxisAngle(host.spinAxis, columns.rotation[slot]!)
    host.tempOrientation
      .copy(host.camera ? host.cameraQuaternion : particle.spawnRotation)
      .multiply(host.spinQuaternion)
      .toArray(columns.worldQuaternion, slot * 4)
    return
  }
  let direction: Vector3
  if (host.config.directionMode === 'custom_direction') {
    const custom = host.evaluateParticleVectorBedrockInto(
      particle,
      host.compiledDirectionCustom,
      host.tempSpawnDirection
    )
    direction = host.tempDirection.set(custom[0], custom[1], custom[2])
  } else {
    direction = host.tempDirection.fromArray(columns.worldVelocity, slot * 3)
  }
  let facingQuaternion: Quaternion
  const minSpeed =
    host.config.directionMode === 'derive_from_velocity'
      ? number(
          host.staticDirectionMinSpeed ??
            host.evaluateCompiledParticle(particle, host.compiledDirectionMinSpeed),
          0.01
        )
      : 0
  const hasDirection = direction.lengthSq() >= Math.max(minSpeed ** 2, 1e-8)
  if (host.facingPlane) {
    // Emitter-transform billboards are planes in emitter space. They must
    // not acquire a camera orientation merely because the emitter is still.
    facingQuaternion = orientationForParticle(host, particle, direction)
  } else if (facing === 'direction_x' || facing === 'direction_y' || facing === 'direction_z') {
    // Direction billboards have no meaningful orientation when their
    // direction is zero. Bedrock keeps the particle in its spawn/emitter
    // orientation in that case rather than turning it into a billboard.
    facingQuaternion = hasDirection
      ? orientationForParticle(host, particle, direction)
      : particle.spawnRotation
  } else if (facing === 'lookat_direction' && !hasDirection) {
    // lookat_direction is camera-dependent when it has no usable velocity.
    facingQuaternion = host.camera ? host.cameraQuaternion : particle.spawnRotation
  } else {
    facingQuaternion = orientationForParticle(host, particle, direction)
  }
  host.spinQuaternion.setFromAxisAngle(host.spinAxis, host.arena.columns.rotation[slot]!)
  host.tempOrientation
    .copy(facingQuaternion)
    .multiply(host.spinQuaternion)
    .toArray(host.arena.columns.worldQuaternion, slot * 4)
}

function orientationForParticle(
  host: ParticleEffectInstance,
  particle: ParticleState,
  velocity: Vector3
) {
  const facing = host.facingMode
  if (facing === 'rotate_xyz') return host.camera ? host.cameraQuaternion : particle.spawnRotation
  if (host.facingPlane)
    return host.attachment?.transform
      ? host.emitterPlaneRotation
      : host.tempEmitterQuaternion.copy(particle.spawnRotation).multiply(host.facingPlane)

  const particlePosition = particle.worldPosition
  const direction = host.tempFacingDirection
  if (
    facing === 'rotate_y' ||
    facing === 'lookat_y' ||
    facing === 'lookat_xyz' ||
    facing === 'lookat_direction'
  ) {
    if (facing === 'lookat_direction') direction.copy(velocity)
    else if (host.camera) direction.copy(host.cameraPosition).sub(particlePosition)
    else direction.set(0, 0, 1)
    if (facing === 'rotate_y' || facing === 'lookat_y') direction.y = 0
    if (direction.lengthSq() < 1e-8) direction.set(0, 0, 1)
    direction.normalize()
    return billboardQuaternion(host, direction)
  }
  if (facing === 'direction_x' || facing === 'direction_y' || facing === 'direction_z') {
    const axis = facing.at(-1)
    if (velocity.lengthSq() < 1e-8) return particle.spawnRotation
    if (axis === 'x') return axisQuaternion(host, velocity, host.tempAxis.set(1, 0, 0))
    if (axis === 'y') return axisQuaternion(host, velocity, host.tempAxis.set(0, 1, 0))
    return axisQuaternion(host, velocity, host.tempAxis.set(0, 0, 1))
  }
  return host.camera ? host.cameraQuaternion : particle.spawnRotation
}

function billboardQuaternion(host: ParticleEffectInstance, normal: Vector3) {
  host.tempNormal.copy(normal).normalize()
  host.tempUp.set(0, 1, 0)
  if (Math.abs(host.tempNormal.dot(host.tempUp)) > 0.999) host.tempUp.set(0, 0, 1)
  host.tempRight.crossVectors(host.tempUp, host.tempNormal).normalize()
  host.tempUp.crossVectors(host.tempNormal, host.tempRight).normalize()
  host.tempBasis.makeBasis(host.tempRight, host.tempUp, host.tempNormal)
  return host.tempQuaternion.setFromRotationMatrix(host.tempBasis)
}

function axisQuaternion(host: ParticleEffectInstance, direction: Vector3, axis: Vector3) {
  const target = host.tempFacingDirection.copy(direction).normalize()
  const helper = Math.abs(target.y) < 0.99 ? host.tempUp.set(0, 1, 0) : host.tempUp.set(1, 0, 0)
  const side = host.tempSide.crossVectors(helper, target).normalize()
  const up = host.tempRight.crossVectors(target, side).normalize()
  if (axis.x) host.tempBasis.makeBasis(target, up, side.negate())
  else if (axis.y) host.tempBasis.makeBasis(side, target, up.negate())
  else host.tempBasis.makeBasis(side, up, target)
  return host.tempQuaternion.setFromRotationMatrix(host.tempBasis)
}

/** Rotation from the XY billboard plane to an `emitter_transform_*` plane; null for other modes. */
export function resolveFacingPlane(facing: string): Quaternion | null {
  if (!facing.startsWith('emitter_transform_')) return null
  const plane = new Quaternion()
  if (facing.endsWith('_xz')) plane.setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2)
  else if (facing.endsWith('_yz')) plane.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2)
  return plane
}

export function killPlaneValue(host: ParticleEffectInstance, particle: ParticleState) {
  const plane = host.compiledKillPlane
  if (!plane) return undefined
  const origin = host.tempKillOrigin.setFromMatrixPosition(host.currentAttachmentMatrix())
  if (host.eventPosition) origin.add(host.eventPosition)
  // Bedrock defines the plane as relative to the emitter origin but
  // oriented in world space: attachment rotation does not rotate the
  // authored A/B/C coefficients.
  const position = host.tempKillPosition.copy(particle.worldPosition).sub(origin)
  const coefficients = host.tempKillPlaneCoefficients
  coefficients[0] = host.evaluateCompiledParticle(particle, plane[0])
  coefficients[1] = host.evaluateCompiledParticle(particle, plane[1])
  coefficients[2] = host.evaluateCompiledParticle(particle, plane[2])
  coefficients[3] = host.evaluateCompiledParticle(particle, plane[3])
  return (
    coefficients[0] * (position.x / BEDROCK_MODEL_UNITS_PER_BLOCK) +
    coefficients[1] * (position.y / BEDROCK_MODEL_UNITS_PER_BLOCK) +
    coefficients[2] * (position.z / BEDROCK_MODEL_UNITS_PER_BLOCK) +
    coefficients[3]
  )
}

// Allocate once on the first point-query sweep per emitter. Never share
// scratch between effects since a world callback may advance another effect.
export class SweepScratch {
  readonly point: Vec3 = [0, 0, 0]
  readonly plus: Vec3 = [0, 0, 0]
  readonly minus: Vec3 = [0, 0, 0]
  readonly axisNormal = new Vector3()
  readonly result: { position: Vec3; normal: Vec3 } = { position: [0, 0, 0], normal: [0, 0, 0] }
}

function sample(from: Vec3, dx: number, dy: number, dz: number, t: number, target: Vec3): Vec3 {
  target[0] = from[0] + dx * t
  target[1] = from[1] + dy * t
  target[2] = from[2] + dz * t
  return target
}
function solidAt(
  isSolid: (position: Vec3) => boolean,
  probeRadius: number,
  position: Vec3
): boolean {
  if (isSolid(position)) return true
  if (probeRadius <= 0) return false
  // Probe the particle's six axial extents as well as its center. This
  // expands a point-solid query enough to account for the authored
  // collision radius without requiring a block-shape API.
  for (let axis = 0; axis < 3; axis++) {
    const component = position[axis]!
    position[axis] = component + probeRadius
    let solid = isSolid(position)
    position[axis] = component - probeRadius
    solid ||= isSolid(position)
    position[axis] = component
    if (solid) return true
  }
  return false
}

/**
 * A yes/no solid test can only approximate slopes and simultaneous corner
 * contacts. Hosts with surface geometry can supply resolveCollision directly.
 */
export function resolveFallbackCollision(
  from: Vec3,
  to: Vec3,
  radius: number,
  isSolid: (position: Vec3) => boolean,
  scratch = new SweepScratch()
) {
  const dx = to[0] - from[0]
  const dy = to[1] - from[1]
  const dz = to[2] - from[2]
  const distance = Math.hypot(dx, dy, dz)
  const probeRadius = Math.min(0.5, Math.max(0, radius))
  const sampleStep = Math.max(0.0625, Math.min(0.25, probeRadius > 0 ? probeRadius * 0.5 : 0.125))
  const sampleCount = Math.min(4096, Math.max(1, Math.ceil(distance / sampleStep)))
  const { point, plus, minus, result, axisNormal } = scratch
  let hitIndex = -1
  for (let index = 0; index <= sampleCount; index++) {
    if (solidAt(isSolid, probeRadius, sample(from, dx, dy, dz, index / sampleCount, point))) {
      hitIndex = index
      break
    }
  }
  if (hitIndex < 0) return null

  let low = hitIndex === 0 ? 0 : (hitIndex - 1) / sampleCount
  let high = hitIndex / sampleCount
  for (let iteration = 0; iteration < 8 && high - low > 1e-5; iteration++) {
    const middle = (low + high) * 0.5
    if (solidAt(isSolid, probeRadius, sample(from, dx, dy, dz, middle, point))) high = middle
    else low = middle
  }
  // Probe the solid side for the normal, but restart on the free side.
  const hit = sample(from, dx, dy, dz, high, point)
  // Prefer an axis-aligned normal when the point query exposes one. This
  // keeps ground and wall bounces stable; diagonal/opaque hosts fall back
  // to the direction opposing the swept segment.
  const normalProbe = Math.max(0.01, Math.min(0.1, Math.max(probeRadius, 0.05)))
  let nx = 0
  let ny = 0
  let nz = 0
  for (let i = 0; i < 3; i++) plus[i] = minus[i] = hit[i]!
  for (let i = 0; i < 3; i++) {
    const axis = i as 0 | 1 | 2
    plus[axis] = hit[axis] + normalProbe
    minus[axis] = hit[axis] - normalProbe
    const plusSolid = isSolid(plus)
    const minusSolid = isSolid(minus)
    if (plusSolid !== minusSolid) {
      const value = plusSolid ? -1 : 1
      if (axis === 0) nx = value
      else if (axis === 1) ny = value
      else nz = value
    }
    plus[axis] = hit[axis]
    minus[axis] = hit[axis]
  }
  const position = sample(from, dx, dy, dz, low, result.position)
  axisNormal.set(nx, ny, nz)
  if (axisNormal.lengthSq() === 0 && probeRadius > normalProbe && high > low) {
    // A large radius may touch beyond the local probes. Accept only extents
    // that crossed into the solid along their axis since the last free sample.
    for (let index = 0; index < 3; index++) {
      const axis = index as 0 | 1 | 2
      const direction = Math.sign(to[axis] - from[axis])
      if (!direction) continue
      const offset = direction * probeRadius
      plus[axis] = hit[axis] + offset
      minus[axis] = position[axis] + offset
      if (isSolid(plus) && !isSolid(minus)) {
        // A flat face allows the particle to slide freely. Probe the entire
        // radius along that tangent, retaining the fallback at corners and slopes.
        sample(from, dx, dy, dz, high + normalProbe / distance, plus)
        plus[axis] = position[axis]
        if (solidAt(isSolid, probeRadius, plus)) break
        axisNormal.setComponent(axis, -direction)
        break
      }
      plus[axis] = hit[axis]
      minus[axis] = hit[axis]
    }
  }
  if (axisNormal.lengthSq() === 0) {
    if (distance < 1e-4) axisNormal.set(0, 1, 0)
    else axisNormal.set(-dx, -dy, -dz)
  }
  axisNormal.normalize().toArray(result.normal)
  return result
}

export function simulateWorldInteractions(
  host: ParticleEffectInstance,
  particle: ParticleState,
  delta: number,
  prevX: number,
  prevY: number,
  prevZ: number
) {
  const hasTravelEvents = host.hasParticleTravelEvents
  const hasKillPlane = host.compiledKillPlane !== undefined
  const needsWorld =
    host.config.expireInBlocks.length > 0 ||
    host.config.expireNotInBlocks.length > 0 ||
    Boolean(host.config.collision?.enabled)
  if (!host.hasParticleWorldInteractions) return false

  const offset = particle.slot * 3
  const positions = host.arena.columns.worldPosition
  const current = host.tempParticleBedrockPosition
  if (needsWorld) {
    current[0] = positions[offset]! / BEDROCK_MODEL_UNITS_PER_BLOCK
    current[1] = positions[offset + 1]! / BEDROCK_MODEL_UNITS_PER_BLOCK
    current[2] = positions[offset + 2]! / BEDROCK_MODEL_UNITS_PER_BLOCK
  }
  if (hasTravelEvents) {
    const previousDistance = particle.travelledDistance
    const dx = positions[offset]! - prevX,
      dy = positions[offset + 1]! - prevY,
      dz = positions[offset + 2]! - prevZ
    particle.travelledDistance +=
      Math.sqrt(dx * dx + dy * dy + dz * dz) / BEDROCK_MODEL_UNITS_PER_BLOCK
    const travelEvents = host.particleTravelDistanceEvents
    const travelled = particle.travelledDistance
    for (let index = 0; index < travelEvents.length; index++) {
      const entry = travelEvents[index]!
      if (entry.distance <= previousDistance) continue
      if (entry.distance > travelled) break
      host.triggerEvents(entry.names, particle)
    }
  }

  const plane = hasKillPlane ? killPlaneValue(host, particle) : undefined
  if (plane !== undefined) {
    const previous = particle.previousPlaneValue ?? plane
    particle.previousPlaneValue = plane
    // A particle commonly spawns exactly on the authored plane (for
    // example, the preview's point emitter at y=0). Treat leaving zero as
    // a crossing too; strict sign checks otherwise let that particle pass
    // through forever because its first previous value is exactly zero.
    if ((previous <= 0 && plane > 0) || (previous >= 0 && plane < 0)) return true
  }

  if (!needsWorld) return false
  const world = host.options.world
  const isSolid = world?.isSolid
  const getBlock = world?.getBlock
  const resolveCollision = world?.resolveCollision
  if (!isSolid && !getBlock && !resolveCollision) {
    host.addDiagnosticOnce({
      severity: 'warning',
      code: host.config.collision?.enabled ? 'collision-query-required' : 'world-query-required',
      component: host.config.collision?.enabled
        ? 'particle_motion_collision'
        : 'particle_expire_if_in_blocks',
      message: 'This particle component requires a ParticleRuntimeOptions.world query.'
    })
    return false
  }
  const rawBlock = getBlock?.(current)
  const block = rawBlock ? normalizeBlockName(rawBlock) : undefined
  const collision = host.config.collision
  const expressions = host.compiledCollision
  const collisionEnabled = Boolean(
    expressions && host.evaluateCompiledParticle(particle, expressions.enabled) !== 0
  )
  let collisionHit: { position: Vec3; normal: Vec3 } | null = null
  if (collisionEnabled) {
    const collisionFrom = host.tempCollisionFrom
    collisionFrom[0] = prevX / BEDROCK_MODEL_UNITS_PER_BLOCK
    collisionFrom[1] = prevY / BEDROCK_MODEL_UNITS_PER_BLOCK
    collisionFrom[2] = prevZ / BEDROCK_MODEL_UNITS_PER_BLOCK
    const collisionRadius = expressions
      ? Math.max(0, host.evaluateCompiledParticle(particle, expressions.radius))
      : 0
    collisionHit = resolveCollision
      ? resolveCollision(collisionFrom, current, collisionRadius)
      : isSolid
        ? resolveFallbackCollision(
            collisionFrom,
            current,
            collisionRadius,
            isSolid,
            (host.sweepScratch ??= new SweepScratch())
          )
        : null
  }
  const solid =
    collisionHit !== null ||
    (isSolid ? Boolean(isSolid(current)) : Boolean(block && block !== 'air'))
  if (block) {
    if (host.expireInBlockSet?.has(block)) return true
    if (host.expireNotInBlockSet && !host.expireNotInBlockSet.has(block)) return true
  }
  if ((host.expireInBlockSet || host.expireNotInBlockSet) && !getBlock) {
    host.addDiagnosticOnce({
      severity: 'warning',
      code: 'block-query-required',
      component: 'particle_expire_if_in_blocks',
      message: 'Block-name expiration components require ParticleRuntimeOptions.world.getBlock.'
    })
  }

  if (!collision || !expressions || !collisionEnabled || !solid) return false
  const velocityBeforeCollision = particle.worldVelocity.length() / BEDROCK_MODEL_UNITS_PER_BLOCK
  for (const event of expressions.events) {
    if (
      velocityBeforeCollision >=
      Math.max(0, host.evaluateCompiledParticle(particle, event.minSpeed))
    ) {
      host.triggerEvents(event.names, particle)
    }
  }
  if (collision.expireOnContact) return true
  const restitution = Math.max(0, host.evaluateCompiledParticle(particle, expressions.restitution))
  const drag = Math.max(0, host.evaluateCompiledParticle(particle, expressions.drag))
  if (collisionHit) {
    particle.worldPosition.set(
      collisionHit.position[0] * BEDROCK_MODEL_UNITS_PER_BLOCK,
      collisionHit.position[1] * BEDROCK_MODEL_UNITS_PER_BLOCK,
      collisionHit.position[2] * BEDROCK_MODEL_UNITS_PER_BLOCK
    )
    host.tempNormal
      .set(collisionHit.normal[0], collisionHit.normal[1], collisionHit.normal[2])
      .normalize()
    const normalSpeed = particle.worldVelocity.dot(host.tempNormal)
    if (normalSpeed < 0)
      particle.worldVelocity.addScaledVector(host.tempNormal, -(1 + restitution) * normalSpeed)
    const tangent = host.tempVector
      .copy(particle.worldVelocity)
      .addScaledVector(host.tempNormal, -particle.worldVelocity.dot(host.tempNormal))
    const tangentSpeed = tangent.length()
    const slowedSpeed = Math.max(0, tangentSpeed - drag * delta * BEDROCK_MODEL_UNITS_PER_BLOCK)
    if (tangentSpeed > 1e-8) {
      particle.worldVelocity.addScaledVector(tangent, slowedSpeed / tangentSpeed - 1)
    }
  } else {
    // Legacy point-solid hosts do not expose a contact normal. Preserve a
    // useful Bedrock-compatible fallback for the common ground case while
    // making the richer swept query available to real world integrations.
    particle.worldPosition.set(prevX, prevY, prevZ)
    if (particle.worldVelocity.y < 0)
      particle.worldVelocity.y = -particle.worldVelocity.y * restitution
    const horizontalSpeed = Math.hypot(particle.worldVelocity.x, particle.worldVelocity.z)
    const slowedHorizontalSpeed = Math.max(
      0,
      horizontalSpeed - drag * delta * BEDROCK_MODEL_UNITS_PER_BLOCK
    )
    if (horizontalSpeed > 1e-8) {
      const factor = slowedHorizontalSpeed / horizontalSpeed
      particle.worldVelocity.x *= factor
      particle.worldVelocity.z *= factor
    }
  }
  if (host.config.emitterLocalSpace.position) {
    host.tempCollisionInverse.copy(host.currentAttachmentMatrix()).invert()
    particle.localPosition.copy(particle.worldPosition)
    if (host.eventPosition) particle.localPosition.sub(host.eventPosition)
    particle.localPosition.applyMatrix4(host.tempCollisionInverse)
    host.tempEmitterQuaternion.setFromRotationMatrix(host.currentAttachmentMatrix()).invert()
    particle.localVelocity
      .copy(particle.worldVelocity)
      .sub(particle.inheritedVelocity)
      .applyQuaternion(host.tempEmitterQuaternion)
  }
  return false
}

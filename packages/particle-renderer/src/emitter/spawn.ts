/** @internal Particle spawn batching and shape sampling. */
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '../units'
import type { MolangValue } from '@salplabs/molang'
import { cloneVariables } from '../particleEvaluation'
import { identityMatrix, type ParticleState } from '../arena'
import type { SeededRandom } from '../prng'
import type { Vec3 } from '../types'
import { killPlaneValue } from './update'
import type { ParticleEffectInstance } from '../emitter'

export function profileNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

export function spawnParticles(host: ParticleEffectInstance, count: number, enforceMaximum = true) {
  const program = host.program
  const { config } = program
  const maximumExpression =
    config.rateMode === 'manual'
      ? host.expressions.evaluateCompiledEmitter(program.maximum)
      : host.loopMaximum
  const maximum = enforceMaximum
    ? Math.max(0, Math.min(host.maxParticleCapacity, Math.floor(maximumExpression)))
    : host.maxParticleCapacity
  const amount = Math.min(Math.max(0, Math.floor(count)), maximum - host.arena.activeCount)
  if (amount <= 0) return
  const spawnStart = host.options.onProfile ? profileNow() : 0
  const molangPhaseStart = host.options.onProfile ? profileNow() : 0
  // Unattached emitters share the identity for every birth. Only a
  // world-space parametric trajectory reads its birth transform later.
  const spawnMatrix = host.currentAttachmentMatrix()
  const spawnRotation = host.tempEmitterQuaternion.setFromRotationMatrix(spawnMatrix)
  const matrixElements = spawnMatrix.elements
  const spawnMatrixIdentity =
    matrixElements[0] === 1 &&
    matrixElements[1] === 0 &&
    matrixElements[2] === 0 &&
    matrixElements[4] === 0 &&
    matrixElements[5] === 1 &&
    matrixElements[6] === 0 &&
    matrixElements[8] === 0 &&
    matrixElements[9] === 0 &&
    matrixElements[10] === 1 &&
    matrixElements[12] === 0 &&
    matrixElements[13] === 0 &&
    matrixElements[14] === 0
  const birthMatrix =
    !spawnMatrixIdentity && program.parametricMotionEnabled && !config.emitterLocalSpace.position
      ? spawnMatrix.clone()
      : identityMatrix
  const spawnRotationIdentity =
    spawnRotation.x === 0 && spawnRotation.y === 0 && spawnRotation.z === 0 && spawnRotation.w === 1
  host.tempSpawnInverseRotation.copy(spawnRotation).invert()
  const sharedParticleVariables =
    config.particleCreationEvents.length === 0 && program.needsEmitterSnapshot
      ? cloneVariables(host.expressions.emitterVariables)
      : undefined
  const locatorBasis = host.attachment?.mode === 'locator'
  const { x: qx, y: qy, z: qz, w: qw } = spawnRotation
  const firstSpawnIndex = host.arena.activeCount
  for (let index = 0; index < amount; index++) {
    const particle = host.arena.acquire()
    if (!particle) break
    const {
      localPosition,
      worldPosition,
      localVelocity,
      worldVelocity,
      inheritedVelocity,
      inheritedLocalVelocity,
      randomValues
    } = host.arena.columns
    if (host.options.onProfile) host.profileSpawnParticles++
    particle.id = host.particleSerial++
    particle.bornAt = host.elapsedTimeSeconds
    const random = particle.random.reset(Math.floor(host.random.next() * 0xffffffff))
    const slot = particle.slot
    inheritedLocalVelocity[slot * 3] = 0
    inheritedLocalVelocity[slot * 3 + 1] = 0
    inheritedLocalVelocity[slot * 3 + 2] = 0
    particle.age = 0
    particle.lifetime = 1
    randomValues[slot * 4 + 0] = random.next()
    randomValues[slot * 4 + 1] = random.next()
    randomValues[slot * 4 + 2] = random.next()
    randomValues[slot * 4 + 3] = random.next()
    if (sharedParticleVariables) {
      particle.variables = Object.create(sharedParticleVariables) as Record<string, MolangValue>
    } else if (program.needsEmitterSnapshot || config.particleCreationEvents.length > 0) {
      particle.variables = cloneVariables(host.expressions.emitterVariables)
    } else if (program.needsParticleVariableReset) {
      particle.variables = Object.create(null) as Record<string, MolangValue>
    }
    particle.variablesShared = sharedParticleVariables !== undefined
    particle.variablesEpoch = -1
    particle.spawnMatrix = birthMatrix
    // Keep the authored emitter rotation per particle. `spawnRotation` is
    // backed by a reusable scratch quaternion and orientation updates may
    // compose additional plane rotations onto that scratch value.
    particle.spawnRotation.copy(spawnRotation)
    particle.travelledDistance = 0
    particle.previousPlaneValue = undefined
    particle.uvX = 0
    particle.uvY = 0
    particle.uvWidth = 1
    particle.uvHeight = 1
    particle.uvReady = false
    particle.uvFrame = -1
    // Motion variables are written in full on entry to the particle context.
    if (
      program.needsParticlePosition ||
      config.particleCreationExpressions.length > 0 ||
      config.particleCreationEvents.length > 0
    ) {
      if (spawnMatrixIdentity) particle.worldPosition.set(0, 0, 0)
      else particle.worldPosition.setFromMatrixPosition(spawnMatrix)
      if (host.eventPosition) particle.worldPosition.add(host.eventPosition)
    }
    if (program.needsParticleDirection) particle.worldVelocity.set(0, 0, 0)
    const previousParticle = host.expressions.enterParticleContext(particle)
    {
      // Bedrock evaluates particle lifetime before particle creation
      // expressions/events. This matters when creation logic reads
      // variable.particle_lifetime or selects a flipbook by lifetime.
      const lifetime =
        program.lifetime.staticValue ??
        host.expressions.evaluateCompiledParticle(particle, program.lifetime)
      particle.lifetime = Number.isFinite(lifetime) ? Math.max(0, lifetime) : 1
      if (host.skipBirth(particle)) {
        host.expressions.leaveParticleContext(particle, previousParticle)
        continue
      }
      host.expressions.updateParticleLifetimeSlot(particle)
      host.expressions.runCompiledParticleExpressions(particle, program.particleCreationExpressions)
      // Creation events are allowed to mutate emitter variables which are
      // subsequently consumed by the shape and initial-speed expressions.
      // They still receive the seeded particle context.
      const creationEffects = host.triggerEvents(config.particleCreationEvents, particle, true)
      const localBedrockPosition = spawnPosition(host, random, particle)
      // Scalars end to end: every component below lands directly in the arena
      // columns, so no Vector3 or toArray call sits on the per-particle path.
      const lx = locatorBasis
        ? -(localBedrockPosition[0] * BEDROCK_MODEL_UNITS_PER_BLOCK)
        : localBedrockPosition[0] * BEDROCK_MODEL_UNITS_PER_BLOCK
      const ly = locatorBasis
        ? -(localBedrockPosition[1] * BEDROCK_MODEL_UNITS_PER_BLOCK)
        : localBedrockPosition[1] * BEDROCK_MODEL_UNITS_PER_BLOCK
      const lz = localBedrockPosition[2] * BEDROCK_MODEL_UNITS_PER_BLOCK
      const speed =
        host.manualVelocity ?? spawnVelocity(host, localBedrockPosition, random, particle)
      const vx = locatorBasis
        ? -(speed[0] * BEDROCK_MODEL_UNITS_PER_BLOCK)
        : speed[0] * BEDROCK_MODEL_UNITS_PER_BLOCK
      const vy = locatorBasis
        ? -(speed[1] * BEDROCK_MODEL_UNITS_PER_BLOCK)
        : speed[1] * BEDROCK_MODEL_UNITS_PER_BLOCK
      const vz = speed[2] * BEDROCK_MODEL_UNITS_PER_BLOCK
      let wx = lx
      let wy = ly
      let wz = lz
      if (!spawnMatrixIdentity) {
        const w =
          1 /
          (matrixElements[3]! * lx +
            matrixElements[7]! * ly +
            matrixElements[11]! * lz +
            matrixElements[15]!)
        wx =
          (matrixElements[0]! * lx +
            matrixElements[4]! * ly +
            matrixElements[8]! * lz +
            matrixElements[12]!) *
          w
        wy =
          (matrixElements[1]! * lx +
            matrixElements[5]! * ly +
            matrixElements[9]! * lz +
            matrixElements[13]!) *
          w
        wz =
          (matrixElements[2]! * lx +
            matrixElements[6]! * ly +
            matrixElements[10]! * lz +
            matrixElements[14]!) *
          w
      }
      let wvx = vx
      let wvy = vy
      let wvz = vz
      if (!spawnRotationIdentity) {
        const tx = 2 * (qy * vz - qz * vy)
        const ty = 2 * (qz * vx - qx * vz)
        const tz = 2 * (qx * vy - qy * vx)
        wvx = vx + qw * tx + qy * tz - qz * ty
        wvy = vy + qw * ty + qz * tx - qx * tz
        wvz = vz + qw * tz + qx * ty - qy * tx
      }
      const eventPosition = host.eventPosition
      if (eventPosition) {
        wx += eventPosition.x
        wy += eventPosition.y
        wz += eventPosition.z
      }
      let ix = 0
      let iy = 0
      let iz = 0
      const attachmentVelocity = config.emitterLocalSpace.velocity
        ? host.attachment?.velocity
        : undefined
      if (attachmentVelocity) {
        ix = attachmentVelocity[0] * BEDROCK_MODEL_UNITS_PER_BLOCK
        iy = attachmentVelocity[1] * BEDROCK_MODEL_UNITS_PER_BLOCK
        iz = attachmentVelocity[2] * BEDROCK_MODEL_UNITS_PER_BLOCK
        if (locatorBasis) {
          ix = -ix
          iy = -iy
        }
        wvx += ix
        wvy += iy
        wvz += iz
        if (config.emitterLocalSpace.position) {
          particle.inheritedLocalVelocity
            .set(ix, iy, iz)
            .applyQuaternion(host.tempSpawnInverseRotation)
        }
      }
      const offset = particle.slot * 3
      localPosition[offset] = lx
      localPosition[offset + 1] = ly
      localPosition[offset + 2] = lz
      worldPosition[offset] = wx
      worldPosition[offset + 1] = wy
      worldPosition[offset + 2] = wz
      localVelocity[offset] = vx
      localVelocity[offset + 1] = vy
      localVelocity[offset + 2] = vz
      worldVelocity[offset] = wvx
      worldVelocity[offset + 1] = wvy
      worldVelocity[offset + 2] = wvz
      inheritedVelocity[offset] = ix
      inheritedVelocity[offset + 1] = iy
      inheritedVelocity[offset + 2] = iz
      particle.rotation =
        ((program.initialRotation.staticValue ??
          host.expressions.evaluateCompiledParticle(particle, program.initialRotation)) *
          Math.PI) /
        180
      particle.rotationRate =
        ((program.rotationRate.staticValue ??
          host.expressions.evaluateCompiledParticle(particle, program.rotationRate)) *
          Math.PI) /
        180
      particle.rotationDrag = Math.max(
        0,
        program.rotationDrag.staticValue ??
          host.expressions.evaluateCompiledParticle(particle, program.rotationDrag)
      )
      if (program.parametricMotionEnabled) {
        const columns = host.arena.columns
        const offset = particle.slot * 3
        host
          .applyLocatorParticleBasis(
            host.evaluateResolvedParticleVector(particle, program.parametricPosition)
          )
          .toArray(columns.localPosition, offset)
        if (program.parametricDirection) {
          host
            .applyLocatorParticleBasis(
              host.evaluateResolvedParticleVector(particle, program.parametricDirection)
            )
            .toArray(columns.localVelocity, offset)
        }
      }
      if (
        program.parametricRotation &&
        (program.parametricMotionEnabled || config.motion === 'dynamic')
      )
        particle.rotation =
          (host.expressions.evaluateCompiledParticle(particle, program.parametricRotation) *
            Math.PI) /
          180
      host.expressions.refreshParticleMotionVariables(particle)
      host.triggerTimelineEntries(program.particleTimelineEntries, -Number.EPSILON, 0, particle)
      host.updateWorldPosition(particle)
      particle.previousPlaneValue = killPlaneValue(host, particle)
      for (const effect of creationEffects) host.dispatchParticleEffect(effect, particle)
    }
    host.expressions.leaveParticleContext(particle, previousParticle)
  }
  if (host.options.onProfile) host.profileMolangMs += profileNow() - molangPhaseStart
  const renderPreparationStart = host.options.onProfile ? profileNow() : 0
  for (let activeIndex = firstSpawnIndex; activeIndex < host.arena.activeCount; activeIndex++) {
    const particle = host.arena.activeParticles[activeIndex]!
    const previousParticle = host.expressions.enterParticleContext(particle)
    host.updateParticleRenderData(particle)
    host.expressions.leaveParticleContext(particle, previousParticle)
  }
  if (host.options.onProfile) {
    const end = profileNow()
    host.profileMolangMs += renderPreparationStart - molangPhaseStart
    host.profileRenderPreparationMs += end - renderPreparationStart
    host.profileSpawnMs += end - spawnStart
  }
}

function spawnPosition(
  host: ParticleEffectInstance,
  random: SeededRandom,
  particle: ParticleState
) {
  const program = host.program
  const { config } = program
  const offset = host.expressions.evaluateParticleVectorBedrockInto(
    particle,
    program.shapeOffset,
    host.tempSpawnOffset
  )
  const point = host.tempSpawnPoint
  point[0] = offset[0]
  point[1] = offset[1]
  point[2] = offset[2]
  const shape = config.shape
  if (shape === 'box' || shape === 'entity_aabb') {
    const bounds =
      shape === 'entity_aabb' && host.attachment?.bounds
        ? host.attachment.bounds
        : shape === 'entity_aabb'
          ? null
          : null
    const half = host.expressions.evaluateParticleVectorBedrockInto(
      particle,
      program.shapeHalfDimensions,
      host.tempSpawnHalf
    )
    const minX = bounds ? bounds.min[0] : -half[0]
    const minY = bounds ? bounds.min[1] : -half[1]
    const minZ = bounds ? bounds.min[2] : -half[2]
    const maxX = bounds ? bounds.max[0] : half[0]
    const maxY = bounds ? bounds.max[1] : half[1]
    const maxZ = bounds ? bounds.max[2] : half[2]
    if (shape === 'entity_aabb' && !bounds) {
      host.addDiagnosticOnce({
        severity: 'warning',
        code: 'entity-bounds-missing',
        message: 'entity_aabb shape has no attached bounds; using the emitter point.',
        component: 'emitter_shape_entity_aabb'
      })
    } else {
      point[0] += minX + random.next() * (maxX - minX)
      point[1] += minY + random.next() * (maxY - minY)
      point[2] += minZ + random.next() * (maxZ - minZ)
      if (config.shapeSurfaceOnly) {
        const face = Math.floor(random.next() * 6)
        const axis = Math.floor(face / 2)
        const sign = face % 2 === 0 ? 0 : 1
        if (axis === 0) point[0] = offset[0] + (sign ? maxX : minX)
        if (axis === 1) point[1] = offset[1] + (sign ? maxY : minY)
        if (axis === 2) point[2] = offset[2] + (sign ? maxZ : minZ)
      }
    }
  } else if (shape === 'sphere') {
    const radius = Math.max(
      0,
      program.shapeRadius.staticValue ??
        host.expressions.evaluateCompiledParticle(particle, program.shapeRadius)
    )
    const theta = random.range(0, Math.PI * 2)
    const z = random.range(-1, 1)
    const radial = Math.sqrt(Math.max(0, 1 - z * z))
    const distance = config.shapeSurfaceOnly ? radius : radius * Math.cbrt(random.next())
    point[0] += distance * radial * Math.cos(theta)
    point[1] += distance * z
    point[2] += distance * radial * Math.sin(theta)
  } else if (shape === 'disc') {
    const radius = Math.max(
      0,
      program.shapeRadius.staticValue ??
        host.expressions.evaluateCompiledParticle(particle, program.shapeRadius)
    )
    const distance = config.shapeSurfaceOnly ? radius : radius * Math.sqrt(random.next())
    const angle = random.range(0, Math.PI * 2)
    // Scalar port of Vector3.normalize / crossVectors, same operation order.
    const rawNormal = host.expressions.evaluateParticleVectorBedrockInto(
      particle,
      program.shapePlaneNormal,
      host.tempSpawnDirection
    )
    const normalScale =
      1 /
      (Math.sqrt(
        rawNormal[0] * rawNormal[0] + rawNormal[1] * rawNormal[1] + rawNormal[2] * rawNormal[2]
      ) || 1)
    const nx = rawNormal[0] * normalScale
    const ny = rawNormal[1] * normalScale
    const nz = rawNormal[2] * normalScale
    // reference is (0, 1, 0) or (1, 0, 0); tangent = normalize(reference x normal)
    const referenceY = Math.abs(ny) < 0.99
    const rx = referenceY ? 0 : 1
    const ry = referenceY ? 1 : 0
    let tx = ry * nz - 0 * ny
    let ty = 0 * nx - rx * nz
    let tz = rx * ny - ry * nx
    const tangentScale = 1 / (Math.sqrt(tx * tx + ty * ty + tz * tz) || 1)
    tx *= tangentScale
    ty *= tangentScale
    tz *= tangentScale
    let bx = ny * tz - nz * ty
    let by = nz * tx - nx * tz
    let bz = nx * ty - ny * tx
    const bitangentScale = 1 / (Math.sqrt(bx * bx + by * by + bz * bz) || 1)
    bx *= bitangentScale
    by *= bitangentScale
    bz *= bitangentScale
    const cos = Math.cos(angle) * distance
    const sin = Math.sin(angle) * distance
    point[0] += tx * cos + bx * sin
    point[1] += ty * cos + by * sin
    point[2] += tz * cos + bz * sin
  }
  return point
}

function spawnVelocity(
  host: ParticleEffectInstance,
  position: Vec3,
  _random: SeededRandom,
  particle: ParticleState
) {
  const program = host.program
  const { config } = program
  if (program.speedVector)
    return host.expressions.evaluateParticleVectorBedrockInto(
      particle,
      program.speedVector,
      host.tempSpawnVelocityBedrock
    )
  // spawnPosition populated this reusable offset immediately before the
  // velocity calculation; avoid evaluating the same vector twice per spawn.
  const offset = host.tempSpawnOffset
  let direction: Vec3 = host.tempSpawnDirection
  if (config.direction === 'inwards') {
    direction[0] = offset[0] - position[0]
    direction[1] = offset[1] - position[1]
    direction[2] = offset[2] - position[2]
  } else if (config.direction === 'outwards') {
    direction[0] = position[0] - offset[0]
    direction[1] = position[1] - offset[1]
    direction[2] = position[2] - offset[2]
  } else {
    host.expressions.evaluateParticleVectorBedrockInto(particle, program.directionVector, direction)
  }
  const dx = direction[0]
  const dy = direction[1]
  const dz = direction[2]
  const lengthSq = dx * dx + dy * dy + dz * dz
  // Same arithmetic as Vector3.normalize().multiplyScalar(speed).
  const inverseLength = lengthSq >= 1e-8 ? 1 / (Math.sqrt(lengthSq) || 1) : 1
  const speed =
    program.speed.staticValue ?? host.expressions.evaluateCompiledParticle(particle, program.speed)
  const result = host.tempSpawnVelocityBedrock
  result[0] = dx * inverseLength * speed
  result[1] = dy * inverseLength * speed
  result[2] = dz * inverseLength * speed
  return result
}

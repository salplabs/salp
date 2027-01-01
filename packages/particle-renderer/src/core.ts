/** What works without the simulation: parsing, schema contracts and drawing finished batches. */
export { parseParticleDocument } from './config'
export { BEDROCK_MODEL_UNITS_PER_BLOCK } from './units'
export { parseBedrockHexColor, parseBedrockHexColorOrDefault } from './bedrockHexColor'
export type { BedrockHexColor } from './bedrockHexColor'
export type {
  ParticleColor,
  ParticleConfig,
  ParticleExpression,
  ParticleExpressionVec2,
  ParticleExpressionVec3,
  ParticleExpressionVec4
} from './config'
export type {
  ParticleBounds,
  ParticleCollisionHit,
  ParticleDiagnostic,
  ParticleDocument,
  ParticleEventPosition,
  ParticleSoundEvent,
  ParticleSourceUpdate,
  ParticleTextureStatus,
  ParticleUpdateResult,
  TextureSourceUpdate,
  TextureUpdateResult,
  Vec2,
  Vec3,
  Vec4
} from './types'

export { ParticleDrawList } from './particleDrawList'
export { SeededRandom } from './prng'
export { curveType, CurveType, readParticleCurveShape, sampleParticleCurve } from './particleCurve'
export type { ParticleCurveShape } from './particleCurve'
export {
  particleBuiltins,
  particleAge,
  particleLifetime,
  particleRandom,
  emitterAge,
  emitterLifetime
} from './particleSlots'

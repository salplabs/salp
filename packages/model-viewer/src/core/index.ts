export { compileBedrockGeometry } from './geometryCompiler'
export { blockFaceUvRects } from './blockUv'
export {
  UV_FACES,
  boxUvFaceRects,
  boxUvFromFaces,
  boxUvSpan,
  cubeFaceUvRects,
  faceUvRegion,
  faceUvSize,
  perFaceUvRect
} from './cubeUv'
export type { FaceUvRect, FaceUvRegion } from './cubeUv'
export { compiledElements, compiledFaces } from './compiledRecords'
export { resolveItemDisplay } from './itemDisplay'
export type { ItemDisplay, ItemDisplayContext } from './itemDisplay'
export { FACE_DIRECTIONS, POLYGON_DIRECTION } from './types'
export {
  bedrockToViewerPosition,
  bedrockToViewerRotation,
  rotationMat4,
  transformPoint
} from './math'
export { createAnimationPreviewExecutor, evaluateVec3 } from './molangPreview'
export {
  AnimationEffectNames,
  entityEffectNames,
  resolveEntityState
} from '../animations/entityState'
export { EntityRuntime } from '../animations/entityRuntime'
export type {
  ClipScenario,
  EntityScenario,
  ScriptSource,
  TraceFrame,
  TransitionInspection
} from '../animations/entityRuntime'
export type { EntityState } from '../animations/entityState'
export type {
  BedrockFace,
  BedrockGeometry,
  CompiledBedrockGeometry,
  Mat4,
  Vec2,
  Vec3
} from './types'
export type { IGeoSchema, IUVObj } from '../schema/model'
export {
  ANIMATION_EVENT_TRACK_NAMES,
  EFFECT_TRACKS,
  isEventTrack,
  type AnimationEventTrackName,
  type ISingleAnimation
} from '../schema/animation'

export { MaterialCatalog, NAMED_MATERIALS } from '../materials'
export type { MaterialTraits } from '../materials'
export type { RenderFrame, Rgba } from '../animations/renderControllers'
export { patternMatcher as bonePatternMatcher } from '../animations/renderControllers'
export { compileBedrockGeometryAsync } from '#geometry-compiler'

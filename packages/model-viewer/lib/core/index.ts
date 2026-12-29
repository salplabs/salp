export { compileBedrockGeometry, elementBounds } from './geometryCompiler'
export { blockFaceUvRects } from './blockUv'
export {
  FACE_UV_AXES,
  UV_FACES,
  boxUvFaceRects,
  boxUvFromFaces,
  boxUvSpan,
  cubeFaceUvRects,
  faceUvRegion,
  faceUvSize,
  getBedrockBoxUvFaceRect,
  perFaceUvRect,
  uvQuarterTurns,
  writeFaceUvCorners
} from './cubeUv'
export type { FaceUvRect, FaceUvRegion } from './cubeUv'
export { compiledElements, compiledFace, compiledFaces } from './compiledRecords'
export type { CompiledElementRecord, CompiledFaceRecord } from './compiledRecords'
export { ITEM_DISPLAY_CONTEXTS, resolveItemDisplay } from './itemDisplay'
export type { ItemDisplay, ItemDisplayContext } from './itemDisplay'
export { ELEMENT_CUBE, ELEMENT_POLY_MESH, FACE_DIRECTIONS, POLYGON_DIRECTION } from './types'
export {
  bedrockToViewerCubeOrigin,
  bedrockToViewerPosition,
  bedrockToViewerRotation,
  rotationMat4,
  transformPoint,
  locatorScaleCompensation
} from './math'
export {
  createAnimationPreviewExecutor,
  createAnimationPreviewQueryEnv,
  evaluateVec3
} from './molangPreview'
export type { AnimationPreviewQueryEnv } from './molangPreview'
export { emptyEntityState, entityEffectNames, resolveEntityState } from '../Animations/entityState'
export { EntityRuntime, remapCurve } from '../Animations/entityRuntime'
export type {
  ClipRequest,
  ClipScenario,
  ClipStatus,
  EnteredState,
  EntityDefinition,
  EntityScenario,
  ScriptSource,
  StateEffect,
  TraceFrame,
  TransitionInspection
} from '../Animations/entityRuntime'
export type { EntityState, EntityStateSources } from '../Animations/entityState'
export type {
  BedrockAnimation,
  BedrockFace,
  BedrockGeometry,
  CompileGeometryOptions,
  CompiledBedrockGeometry,
  CompiledBone,
  CompiledBounds,
  CompiledElements,
  CompiledFaces,
  CompiledLocator,
  CompilerDiagnostic,
  Mat4,
  Vec2,
  Vec3
} from './types'
export type {
  IBoneSchema,
  ICubeSchema,
  IGeoDescriptionSchema,
  IGeoSchema,
  IPolyMesh,
  IUVConfig,
  IUVObj
} from '../Schema/Model'
export type {
  IAnimations,
  IBoneAnim,
  IParticleEffect,
  ISingleAnimation,
  ISoundEffect,
  TBoneModifier,
  TTimestampEntry
} from '../Schema/Animation'

export { MaterialCatalog, NAMED_MATERIALS } from '../materials'
export type { MaterialBlend, MaterialFacts, MaterialTraits } from '../materials'
export type { RenderFrame, RenderPass, Rgba } from '../Animations/renderControllers'
export { patternMatcher as bonePatternMatcher } from '../Animations/renderControllers'
export { compileBedrockGeometryAsync } from '#geometry-compiler'
export { compiledTransfers } from './compiledTransfers'

import type { IGeoSchema } from '../Schema/Model'

export type Vec2 = [number, number]
export type Vec3 = [number, number, number]
export type Mat4 = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number
]

export type BedrockFace = 'west' | 'east' | 'down' | 'up' | 'north' | 'south'

export type CompilerDiagnostic = {
  code:
    | 'duplicate-bone'
    | 'missing-parent'
    | 'bone-cycle'
    | 'invalid-uv-rotation'
    | 'invalid-texture-size'
    | 'invalid-poly-mesh'
    | 'invalid-index'
    | 'unsupported-texture-mesh'
  message: string
  bone?: string
  cube?: number
  face?: BedrockFace
}

export type CompiledBounds = { min: Vec3; max: Vec3 }

export type CompiledBone = {
  index: number
  name: string
  parentIndex: number
  pivot: Vec3
  rotation: Vec3
  renderGroupId: number
  /**
   * Joint transform at the bone pivot (Blockbench / bridge-core style).
   * Root: T(pivot) * R. Child: parentRest * T(pivot - parentPivot) * R.
   * Skeleton bones and animation deltas use this space.
   */
  restMatrix: Mat4
  /** Inverse of {@link restMatrix}; pairs with bind-pose baked vertices. */
  inverseBindMatrix: Mat4
  /**
   * Cascade of T(pivot)*R*T(-pivot) used only while compiling cube /
   * poly-mesh vertices into bind-pose model space.
   */
  geometryMatrix: Mat4
}

/** Face directions in table order; a face's `direction` indexes this list. */
export const FACE_DIRECTIONS: readonly BedrockFace[] = [
  'west',
  'east',
  'down',
  'up',
  'north',
  'south'
]
/** The `direction` of a poly-mesh polygon, which has none. */
export const POLYGON_DIRECTION = 255

/**
 * One row per drawn face: a cube face (4 vertices, 6 indices) or a poly-mesh
 * polygon (3 or 4 vertices, 3 or 6 indices). Rows of an element are
 * contiguous and in authored order.
 */
export type CompiledFaces = {
  count: number
  vertexStart: Uint32Array
  vertexCount: Uint8Array
  indexStart: Uint32Array
  indexCount: Uint8Array
  element: Uint32Array
  bone: Uint16Array
  /** Index into {@link FACE_DIRECTIONS}, or {@link POLYGON_DIRECTION}. */
  direction: Uint8Array
  /** Clockwise UV rotation in quarter turns (0–3). */
  uvRotation: Uint8Array
  /** Index into `materialInstances`; 0 is the default (no instance). */
  material: Uint16Array
}

export const ELEMENT_CUBE = 0
export const ELEMENT_POLY_MESH = 1

/** One row per cube or poly mesh, in authored order (bone, then cube). */
export type CompiledElements = {
  count: number
  /** {@link ELEMENT_CUBE} or {@link ELEMENT_POLY_MESH}. */
  kind: Uint8Array
  bone: Uint16Array
  /** The cube's index in its bone, or -1 for a poly mesh. */
  cube: Int32Array
  firstFace: Uint32Array
  faceCount: Uint32Array
  /** Six values per element: min x, y, z, then max x, y, z. Empty: +∞ / −∞. */
  bounds: Float64Array
}

export type CompiledLocator = {
  name: string
  boneIndex: number
  offset: Vec3
  rotation: Vec3
  ignoreInheritedScale: boolean
  bindMatrix: Mat4
}

/**
 * Renderer-independent, structured-cloneable Bedrock geometry.
 *
 * Positions are in the right-handed viewer basis used by Blockbench /
 * bridge-core (Bedrock model space with X reflected). UVs use logical
 * texture texels with a top-left origin. No renderer-specific V flip or
 * texture-bleed inset is applied.
 */
export type CompiledBedrockGeometry = {
  /** All elements use the canonical box winding, axes and unturned UV rectangles. */
  axisBoxes?: boolean
  textureSize: Vec2
  positions: Float32Array
  normals: Float32Array
  uvs: Float32Array
  indices: Uint32Array
  boneIndices: Uint16Array
  bones: CompiledBone[]
  faces: CompiledFaces
  elements: CompiledElements
  /** Material instance names by slot; slot 0 is null, the default. */
  materialInstances: (string | null)[]
  locators: CompiledLocator[]
  bounds: CompiledBounds
  diagnostics: CompilerDiagnostic[]
}

export type CompileGeometryOptions = {
  /** Used only when the geometry description omits a valid logical size. */
  fallbackTextureSize?: Vec2
}

export type BedrockGeometry = IGeoSchema
export type { ISingleAnimation as BedrockAnimation } from '../Schema/Animation'

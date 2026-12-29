import { boxCursor, type BoxTransfer } from './boxTransfer'
import type { IGeoSchema, IUVConfig, IUVObj } from '../Schema/Model'
import {
  FACE_UV_AXES,
  UV_FACES,
  uvQuarterTurns,
  writeBoxFaceUvCorners,
  writeUvRectCorners
} from './cubeUv'
import {
  IDENTITY_MAT4,
  bedrockToViewerPosition,
  bedrockToViewerRotation,
  invertRigidMat4,
  multiplyMat4,
  pivotRotationMat4,
  rotationMat4,
  translationMat4
} from './math'
import {
  ELEMENT_CUBE,
  ELEMENT_POLY_MESH,
  POLYGON_DIRECTION,
  type BedrockFace,
  type CompileGeometryOptions,
  type CompiledBedrockGeometry,
  type CompiledBounds,
  type CompiledElements,
  type CompiledFaces,
  type CompilerDiagnostic,
  type Mat4,
  type Vec2,
  type Vec3
} from './types'

type FaceDefinition = {
  name: BedrockFace
  normal: Vec3
  /** TL, TR, BL, BR in normalized cube coordinates, viewed from outside. */
  corners: readonly Vec3[]
}

/** Each face's normal and corners (TL, TR, BL, BR) in normalized viewer cube space. */
export const FACE_DEFINITIONS: readonly FaceDefinition[] = [
  {
    name: 'west',
    normal: [-1, 0, 0],
    corners: [
      [0, 1, 0],
      [0, 1, 1],
      [0, 0, 0],
      [0, 0, 1]
    ]
  },
  {
    name: 'east',
    normal: [1, 0, 0],
    corners: [
      [1, 1, 1],
      [1, 1, 0],
      [1, 0, 1],
      [1, 0, 0]
    ]
  },
  {
    name: 'down',
    normal: [0, -1, 0],
    corners: [
      [0, 0, 1],
      [1, 0, 1],
      [0, 0, 0],
      [1, 0, 0]
    ]
  },
  {
    name: 'up',
    normal: [0, 1, 0],
    corners: [
      [0, 1, 0],
      [1, 1, 0],
      [0, 1, 1],
      [1, 1, 1]
    ]
  },
  {
    name: 'north',
    normal: [0, 0, -1],
    corners: [
      [1, 1, 0],
      [0, 1, 0],
      [1, 0, 0],
      [0, 0, 0]
    ]
  },
  {
    name: 'south',
    normal: [0, 0, 1],
    corners: [
      [0, 1, 1],
      [1, 1, 1],
      [0, 0, 1],
      [1, 0, 1]
    ]
  }
]

function finiteVec3(value: unknown, fallback: Vec3 = [0, 0, 0]): Vec3 {
  if (!Array.isArray(value) || value.length < 3) return [fallback[0], fallback[1], fallback[2]]
  const v0 = value[0]
  const v1 = value[1]
  const v2 = value[2]
  return [
    typeof v0 === 'number' && Number.isFinite(v0) ? v0 : fallback[0],
    typeof v1 === 'number' && Number.isFinite(v1) ? v1 : fallback[1],
    typeof v2 === 'number' && Number.isFinite(v2) ? v2 : fallback[2]
  ]
}

function finiteNum(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

// Corner indices into the 8-corner table (bit0=x, bit1=y, bit2=z) for each of
// the 6 faces in FACE_DEFINITIONS order: west, east, down, up, north, south.
// Each face lists [TL, TR, BL, BR] matching FACE_DEFINITIONS[dir].corners.
const FACE_CORNER_INDICES = new Uint8Array([
  // west:  [0,1,0], [0,1,1], [0,0,0], [0,0,1]
  2, 6, 0, 4,
  // east:  [1,1,1], [1,1,0], [1,0,1], [1,0,0]
  7, 3, 5, 1,
  // down:  [0,0,1], [1,0,1], [0,0,0], [1,0,0]
  4, 5, 0, 1,
  // up:    [0,1,0], [1,1,0], [0,1,1], [1,1,1]
  2, 3, 6, 7,
  // north: [1,1,0], [0,1,0], [1,0,0], [0,0,0]
  3, 2, 1, 0,
  // south: [0,1,1], [1,1,1], [0,0,1], [1,0,1]
  6, 7, 4, 5
])

// Normal axis index (0=x, 1=y, 2=z) and sign (-1 or +1) per face direction.
const FACE_NORMAL_AXIS = new Uint8Array([0, 0, 1, 1, 2, 2])
const FACE_NORMAL_SIGN = new Int8Array([-1, 1, -1, 1, -1, 1])

/** Widen the six bounds at `offset` (min xyz, max xyz) to include a point. */
function includePoint(bounds: Float64Array, offset: number, x: number, y: number, z: number) {
  if (x < bounds[offset]!) bounds[offset] = x
  if (y < bounds[offset + 1]!) bounds[offset + 1] = y
  if (z < bounds[offset + 2]!) bounds[offset + 2] = z
  if (x > bounds[offset + 3]!) bounds[offset + 3] = x
  if (y > bounds[offset + 4]!) bounds[offset + 4] = y
  if (z > bounds[offset + 5]!) bounds[offset + 5] = z
}

/** Bounds at `offset` as a box; an element without vertices has zero bounds. */
export function elementBounds(bounds: Float64Array, offset = 0): CompiledBounds {
  return Number.isFinite(bounds[offset]!)
    ? {
        min: [bounds[offset]!, bounds[offset + 1]!, bounds[offset + 2]!],
        max: [bounds[offset + 3]!, bounds[offset + 4]!, bounds[offset + 5]!]
      }
    : { min: [0, 0, 0], max: [0, 0, 0] }
}

function resolveBones(source: IGeoSchema, diagnostics: CompilerDiagnostic[]) {
  const rawBones = source.bones ?? []
  const nameToIndex = new Map<string, number>()
  for (let index = 0; index < rawBones.length; index++) {
    const name = rawBones[index]?.name ?? `bone_${index}`
    if (nameToIndex.has(name)) {
      diagnostics.push({
        code: 'duplicate-bone',
        message: `Duplicate bone name ${name}`,
        bone: name
      })
      continue
    }
    nameToIndex.set(name, index)
  }
  const state = new Uint8Array(rawBones.length)
  /** Bind-pose geometry cascade: T(pivot)*R*T(-pivot) relative to parent geometry. */
  const geometryMatrices: Mat4[] = rawBones.map(() => [...IDENTITY_MAT4])
  /**
   * Skeleton joint cascade. Matches bridge-core / Blockbench:
   * bones live at their pivots so animation rotates cubes around the joint.
   */
  const jointMatrices: Mat4[] = rawBones.map(() => [...IDENTITY_MAT4])
  // Viewer-space pivots/rotations (Blockbench / bridge-core basis).
  const pivots = rawBones.map(bone => bedrockToViewerPosition(finiteVec3(bone.pivot)))
  const rotations = rawBones.map(bone =>
    bedrockToViewerRotation(finiteVec3(bone.rotation ?? bone.bind_pose_rotation))
  )
  const parentIndexes = rawBones.map(bone => {
    if (!bone.parent) return -1
    const parent = nameToIndex.get(bone.parent)
    if (parent === undefined) {
      diagnostics.push({
        code: 'missing-parent',
        message: `Missing parent ${bone.parent} for ${bone.name ?? 'unnamed bone'}`,
        bone: bone.name
      })
      return -1
    }
    return parent
  })

  const visit = (index: number): void => {
    if (state[index] === 2) return
    if (state[index] === 1) {
      const bone = rawBones[index]!
      diagnostics.push({
        code: 'bone-cycle',
        message: `Bone cycle containing ${bone.name ?? index}`,
        bone: bone.name
      })
      parentIndexes[index] = -1
      geometryMatrices[index] = [...IDENTITY_MAT4]
      jointMatrices[index] = [...IDENTITY_MAT4]
      state[index] = 2
      return
    }
    state[index] = 1
    const pivot = pivots[index]!
    const rotation = rotations[index]!
    const parent = parentIndexes[index]!
    if (parent >= 0) visit(parent)

    const geometryOwn = pivotRotationMat4(pivot, rotation)
    geometryMatrices[index] =
      parent >= 0 ? multiplyMat4(geometryMatrices[parent]!, geometryOwn) : geometryOwn

    // Child joints attach in the parent's content space (after -parentPivot),
    // which is equivalent to a local translation of (pivot - parentPivot).
    const parentPivot = parent >= 0 ? pivots[parent]! : ([0, 0, 0] as Vec3)
    const jointOwn = multiplyMat4(
      translationMat4([
        pivot[0] - parentPivot[0],
        pivot[1] - parentPivot[1],
        pivot[2] - parentPivot[2]
      ]),
      rotationMat4(rotation)
    )
    jointMatrices[index] = parent >= 0 ? multiplyMat4(jointMatrices[parent]!, jointOwn) : jointOwn
    state[index] = 2
  }
  for (let index = 0; index < rawBones.length; index++) visit(index)
  return { rawBones, geometryMatrices, jointMatrices, parentIndexes, pivots, rotations }
}

function writeConfiguredFace(
  config: IUVConfig,
  face: BedrockFace,
  size: Vec3,
  rotation: number,
  out: Float32Array,
  offset: number
) {
  const axes = FACE_UV_AXES[face]
  writeUvRectCorners(
    finiteNum(config.uv?.[0], 0),
    finiteNum(config.uv?.[1], 0),
    finiteNum(config.uv_size?.[0], Math.abs(size[axes.width])),
    finiteNum(config.uv_size?.[1], Math.abs(size[axes.height])),
    axes.invert,
    rotation,
    out,
    offset
  )
}

/** Validate every affected face before writing any live data. The compiler emits
 * consecutive quads in direction order, so a dirty cube needs only one upload. */
export function patchCubeUvs(
  source: IGeoSchema,
  data: CompiledBedrockGeometry,
  dirty: readonly number[]
) {
  const { elements, faces, uvs, textureSize } = data
  const w = finiteNum(source.description?.texture_width, 16)
  const h = finiteNum(source.description?.texture_height, 16)
  if ((w > 0 ? w : 16) !== textureSize[0] || (h > 0 ? h : 16) !== textureSize[1]) return false
  for (const element of dirty) {
    const index = elements.bone[element]!
    const bone = source.bones?.[index]
    const cube = bone?.cubes?.[elements.cube[element]!]
    const size = cube?.size
    if (
      !cube ||
      bone?.name !== data.bones[index]?.name ||
      !Array.isArray(size) ||
      size.length < 3 ||
      !Number.isFinite(size[0]) ||
      !Number.isFinite(size[1]) ||
      !Number.isFinite(size[2])
    )
      return false
    const uv = cube.uv
    const first = elements.firstFace[element]!
    const end = first + elements.faceCount[element]!
    let at = first
    const box = Array.isArray(uv) || uv == null
    for (let direction = 0; direction < 6; direction++) {
      let material: string | null = null
      if (!box) {
        const config = uv[FACE_DEFINITIONS[direction]!.name]
        if (!config || typeof config !== 'object') continue
        if (typeof config.material_instance === 'string') material = config.material_instance
        if (uvQuarterTurns(config.uv_rotation) === null) return false
      }
      if (
        at >= end ||
        faces.direction[at] !== direction ||
        faces.vertexCount[at] !== 4 ||
        faces.vertexStart[at] !== faces.vertexStart[first]! + (at - first) * 4 ||
        data.materialInstances[faces.material[at]!] !== material
      )
        return false
      at++
    }
    if (at !== end) return false
  }
  for (const element of dirty) {
    const bone = source.bones![elements.bone[element]!]!
    const cube = bone.cubes![elements.cube[element]!]!
    const size = cube.size!
    const uv = cube.uv
    const first = elements.firstFace[element]!
    const end = first + elements.faceCount[element]!
    if (Array.isArray(uv) || uv == null) {
      writeBoxFaceUvCorners(
        finiteNum(uv?.[0], 0),
        finiteNum(uv?.[1], 0),
        size[0],
        size[1],
        size[2],
        cube.mirror ?? bone.mirror ?? false,
        uvs,
        faces.vertexStart[first]! * 2
      )
      faces.uvRotation.fill(0, first, end)
    } else {
      for (let face = first; face < end; face++) {
        const name = FACE_DEFINITIONS[faces.direction[face]!]!.name
        const config = uv[name]!
        const rotation = uvQuarterTurns(config.uv_rotation)!
        faces.uvRotation[face] = rotation
        writeConfiguredFace(config, name, size, rotation, uvs, faces.vertexStart[face]! * 2)
      }
    }
  }
  return true
}

/** A locator edit only needs the existing bind pose, never cube vertices. */
export function compileLocators(source: IGeoSchema, bones: CompiledBedrockGeometry['bones']) {
  const locators: CompiledBedrockGeometry['locators'] = []
  const raw = source.bones
  if (!raw) return locators
  for (let boneIndex = 0; boneIndex < raw.length; boneIndex++) {
    const entries = raw[boneIndex]!.locators
    if (!entries) continue
    const jointMatrix = bones[boneIndex]!.restMatrix
    for (const [name, raw] of Object.entries(entries)) {
      const offset = bedrockToViewerPosition(finiteVec3(Array.isArray(raw) ? raw : raw.offset))
      const rotation = bedrockToViewerRotation(
        finiteVec3(Array.isArray(raw) ? undefined : raw.rotation)
      )
      const local = multiplyMat4(translationMat4(offset), rotationMat4(rotation))
      locators.push({
        name,
        boneIndex,
        offset,
        rotation,
        ignoreInheritedScale: Array.isArray(raw) ? false : (raw.ignore_inherited_scale ?? false),
        // Locators are bone-local (relative to the joint / pivot), matching
        // Blockbench and bridge-core's pivot-group attachment.
        bindMatrix: multiplyMat4(jointMatrix, local)
      })
    }
  }
  return locators
}

export function compileBedrockGeometry(
  source: IGeoSchema,
  options: CompileGeometryOptions = {}
): CompiledBedrockGeometry {
  return compileTables(source, options)
}

export function compileTables(
  source: IGeoSchema,
  options: CompileGeometryOptions,
  boxes?: BoxTransfer,
  scratch?: Pick<CompiledBedrockGeometry, 'positions' | 'normals' | 'uvs' | 'boneIndices'>
): CompiledBedrockGeometry {
  const diagnostics: CompilerDiagnostic[] = []
  const fallback = options.fallbackTextureSize ?? [16, 16]
  const described: Vec2 = [
    source.description?.texture_width ?? NaN,
    source.description?.texture_height ?? NaN
  ]
  const textureSize: Vec2 = [
    Number.isFinite(described[0]) && described[0] > 0 ? described[0] : fallback[0],
    Number.isFinite(described[1]) && described[1] > 0 ? described[1] : fallback[1]
  ]
  if (
    !Number.isFinite(described[0]) ||
    described[0] <= 0 ||
    !Number.isFinite(described[1]) ||
    described[1] <= 0
  ) {
    diagnostics.push({
      code: 'invalid-texture-size',
      message: `Using fallback texture size ${textureSize[0]}x${textureSize[1]}`
    })
  }

  const { rawBones, geometryMatrices, jointMatrices, parentIndexes, pivots, rotations } =
    resolveBones(source, diagnostics)
  const bones = rawBones.map((bone, index) => ({
    index,
    name: bone.name ?? `bone_${index}`,
    parentIndex: parentIndexes[index]!,
    pivot: pivots[index]!,
    rotation: rotations[index]!,
    renderGroupId: Number.isInteger(bone.render_group_id) ? bone.render_group_id! : 0,
    restMatrix: jointMatrices[index]!,
    inverseBindMatrix: invertRigidMat4(jointMatrices[index]!),
    geometryMatrix: geometryMatrices[index]!
  }))

  // Size every table for the most the geometry can draw, then trim once.
  const nextBox = boxes && boxCursor(boxes)
  let cubeCount = 0
  let polygonCount = 0
  let polyMeshCount = 0
  for (let i = 0; i < rawBones.length; i++) {
    const bone = rawBones[i]!
    cubeCount += bone.cubes?.length ?? boxes?.counts[i] ?? 0
    if (bone.poly_mesh) polyMeshCount++
    if (Array.isArray(bone.poly_mesh?.polys)) polygonCount += bone.poly_mesh.polys.length
  }
  const vertexCapacity = cubeCount * 24 + polygonCount * 4
  const faceCapacity = cubeCount * 6 + polygonCount
  const elementCapacity = cubeCount + polyMeshCount
  // A compacted rig can surrender its private staging columns to the next
  // compile. Never reuse partial capacity or expose a tail from an older rig.
  const reuse = scratch?.boneIndices.length === vertexCapacity ? scratch : undefined
  const positions = reuse?.positions ?? new Float32Array(vertexCapacity * 3)
  const normals = reuse?.normals ?? new Float32Array(vertexCapacity * 3)
  const uvs = reuse?.uvs ?? new Float32Array(vertexCapacity * 2)
  const boneIndices = reuse?.boneIndices ?? new Uint16Array(vertexCapacity)
  const indices = new Uint32Array(cubeCount * 36 + polygonCount * 6)
  const faces: CompiledFaces = {
    count: 0,
    vertexStart: new Uint32Array(faceCapacity),
    vertexCount: new Uint8Array(faceCapacity),
    indexStart: new Uint32Array(faceCapacity),
    indexCount: new Uint8Array(faceCapacity),
    element: new Uint32Array(faceCapacity),
    bone: new Uint16Array(faceCapacity),
    direction: new Uint8Array(faceCapacity),
    uvRotation: new Uint8Array(faceCapacity),
    material: new Uint16Array(faceCapacity)
  }
  const elements: CompiledElements = {
    count: 0,
    kind: new Uint8Array(elementCapacity),
    bone: new Uint16Array(elementCapacity),
    cube: new Int32Array(elementCapacity),
    firstFace: new Uint32Array(elementCapacity),
    faceCount: new Uint32Array(elementCapacity),
    bounds: new Float64Array(elementCapacity * 6)
  }
  const materialInstances: (string | null)[] = [null]
  const materialSlots = new Map<string, number>()
  const materialSlot = (name: string | null) => {
    if (name === null) return 0
    let slot = materialSlots.get(name)
    if (slot === undefined) {
      slot = materialInstances.length
      materialInstances.push(name)
      materialSlots.set(name, slot)
    }
    return slot
  }
  let bMinX = Infinity
  let bMinY = Infinity
  let bMinZ = Infinity
  let bMaxX = -Infinity
  let bMaxY = -Infinity
  let bMaxZ = -Infinity
  let vertexCount = 0
  let indexCount = 0
  // Reusable scratch for the 8 transformed cube corners (24 floats) and
  // 3 normalized face-axis normals (9 floats).
  const cubeCorners = new Float64Array(24)
  const boneAxes = new Float64Array(9)
  const cubeAxes = new Float64Array(9)
  const tempSizeVec: Vec3 = [0, 0, 0]
  const tempPivotVec: Vec3 = [0, 0, 0]
  const tempRotVec: Vec3 = [0, 0, 0]

  const computeAxes = (matrix: Mat4, out: Float64Array) => {
    let x = matrix[0]
    let y = matrix[1]
    let z = matrix[2]
    let inv = 1 / (Math.hypot(x, y, z) || 1)
    out[0] = x * inv
    out[1] = y * inv
    out[2] = z * inv
    x = matrix[4]
    y = matrix[5]
    z = matrix[6]
    inv = 1 / (Math.hypot(x, y, z) || 1)
    out[3] = x * inv
    out[4] = y * inv
    out[5] = z * inv
    x = matrix[8]
    y = matrix[9]
    z = matrix[10]
    inv = 1 / (Math.hypot(x, y, z) || 1)
    out[6] = x * inv
    out[7] = y * inv
    out[8] = z * inv
  }

  /** Transform a point by `matrix` and append it as a vertex of `boneIndex`. */
  const pushVertex = (
    matrix: Mat4,
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    boneIndex: number,
    element: number
  ) => {
    const px = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]
    const py = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]
    const pz = matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]
    const tx = matrix[0] * nx + matrix[4] * ny + matrix[8] * nz
    const ty = matrix[1] * nx + matrix[5] * ny + matrix[9] * nz
    const tz = matrix[2] * nx + matrix[6] * ny + matrix[10] * nz
    const length = Math.hypot(tx, ty, tz) || 1
    const offset = vertexCount * 3
    positions[offset] = px
    positions[offset + 1] = py
    positions[offset + 2] = pz
    normals[offset] = tx / length
    normals[offset + 1] = ty / length
    normals[offset + 2] = tz / length
    uvs[vertexCount * 2] = u
    uvs[vertexCount * 2 + 1] = v
    boneIndices[vertexCount] = boneIndex
    if (px < bMinX) bMinX = px
    if (py < bMinY) bMinY = py
    if (pz < bMinZ) bMinZ = pz
    if (px > bMaxX) bMaxX = px
    if (py > bMaxY) bMaxY = py
    if (pz > bMaxZ) bMaxZ = pz
    includePoint(elements.bounds, element * 6, px, py, pz)
    vertexCount++
  }

  const startElement = (kind: number, boneIndex: number, cube: number) => {
    const element = elements.count++
    elements.kind[element] = kind
    elements.bone[element] = boneIndex
    elements.cube[element] = cube
    elements.firstFace[element] = faces.count
    elements.bounds.set(EMPTY_BOUNDS, element * 6)
    return element
  }

  const pushFace = (
    element: number,
    boneIndex: number,
    vertexStart: number,
    vertices: number,
    indexStart: number,
    direction: number,
    rotation: number,
    material: number
  ) => {
    const face = faces.count++
    faces.vertexStart[face] = vertexStart
    faces.vertexCount[face] = vertices
    faces.indexStart[face] = indexStart
    faces.indexCount[face] = indexCount - indexStart
    faces.element[face] = element
    faces.bone[face] = boneIndex
    faces.direction[face] = direction
    faces.uvRotation[face] = rotation
    faces.material[face] = material
    elements.faceCount[element]!++
  }

  for (let boneIndex = 0; boneIndex < rawBones.length; boneIndex++) {
    const bone = rawBones[boneIndex]!
    const boneName = bone.name ?? `bone_${boneIndex}`
    const boneMatrix = geometryMatrices[boneIndex]!
    if ((bone.texture_meshes?.length ?? 0) > 0) {
      diagnostics.push({
        code: 'unsupported-texture-mesh',
        message: `texture_meshes are not compiled on ${boneName}`,
        bone: boneName
      })
    }
    const rawCubes = bone.cubes
    const length = rawCubes?.length ?? boxes?.counts[boneIndex] ?? 0
    if (length > 0) {
      computeAxes(boneMatrix, boneAxes)
      const boneMirror = bone.mirror ?? false
      const boneInflate = bone.inflate
      for (let cubeIndex = 0; cubeIndex < length; cubeIndex++) {
        const cube = rawCubes ? rawCubes[cubeIndex]! : nextBox!()
        const element = startElement(ELEMENT_CUBE, boneIndex, cubeIndex)
        const rawSize = cube.size
        const sx = Array.isArray(rawSize) && rawSize.length >= 3 ? finiteNum(rawSize[0], 0) : 0
        const sy = Array.isArray(rawSize) && rawSize.length >= 3 ? finiteNum(rawSize[1], 0) : 0
        const sz = Array.isArray(rawSize) && rawSize.length >= 3 ? finiteNum(rawSize[2], 0) : 0
        const rawOrigin = cube.origin
        const origX =
          Array.isArray(rawOrigin) && rawOrigin.length >= 3 ? finiteNum(rawOrigin[0], 0) : 0
        const origY =
          Array.isArray(rawOrigin) && rawOrigin.length >= 3 ? finiteNum(rawOrigin[1], 0) : 0
        const origZ =
          Array.isArray(rawOrigin) && rawOrigin.length >= 3 ? finiteNum(rawOrigin[2], 0) : 0
        // Matches `bedrockToViewerCubeOrigin([origX, origY, origZ], [sx, sy, sz])`:
        // viewer x = -(origin[0] + size[0]), y = origin[1], z = origin[2].
        const ox = -(origX + sx)
        const oy = origY
        const oz = origZ
        const rawInflate = cube.inflate ?? boneInflate
        const inflate = Number.isFinite(rawInflate) ? Number(rawInflate) : 0

        let cubeMatrix: Mat4
        let axes: Float64Array
        if (cube.rotation) {
          const rawPivot = cube.pivot
          if (rawPivot) {
            const px =
              Array.isArray(rawPivot) && rawPivot.length >= 3 ? finiteNum(rawPivot[0], 0) : 0
            const py =
              Array.isArray(rawPivot) && rawPivot.length >= 3 ? finiteNum(rawPivot[1], 0) : 0
            const pz =
              Array.isArray(rawPivot) && rawPivot.length >= 3 ? finiteNum(rawPivot[2], 0) : 0
            tempPivotVec[0] = -px
            tempPivotVec[1] = py
            tempPivotVec[2] = pz
          } else {
            tempPivotVec[0] = ox + sx * 0.5
            tempPivotVec[1] = oy + sy * 0.5
            tempPivotVec[2] = oz + sz * 0.5
          }
          const rawRot = cube.rotation
          const rx = Array.isArray(rawRot) && rawRot.length >= 3 ? finiteNum(rawRot[0], 0) : 0
          const ry = Array.isArray(rawRot) && rawRot.length >= 3 ? finiteNum(rawRot[1], 0) : 0
          const rz = Array.isArray(rawRot) && rawRot.length >= 3 ? finiteNum(rawRot[2], 0) : 0
          tempRotVec[0] = -rx
          tempRotVec[1] = -ry
          tempRotVec[2] = rz
          cubeMatrix = multiplyMat4(boneMatrix, pivotRotationMat4(tempPivotVec, tempRotVec))
          computeAxes(cubeMatrix, cubeAxes)
          axes = cubeAxes
        } else {
          cubeMatrix = boneMatrix
          axes = boneAxes
        }

        // Transform the 8 cube corners once instead of 24 times across 6 faces.
        const x0 = ox - inflate
        const x1 = ox + sx + inflate
        const y0 = oy - inflate
        const y1 = oy + sy + inflate
        const z0 = oz - inflate
        const z1 = oz + sz + inflate
        const m0 = cubeMatrix[0]
        const m1 = cubeMatrix[1]
        const m2 = cubeMatrix[2]
        const m4 = cubeMatrix[4]
        const m5 = cubeMatrix[5]
        const m6 = cubeMatrix[6]
        const m8 = cubeMatrix[8]
        const m9 = cubeMatrix[9]
        const m10 = cubeMatrix[10]
        const m12 = cubeMatrix[12]
        const m13 = cubeMatrix[13]
        const m14 = cubeMatrix[14]
        for (let ci = 0; ci < 8; ci++) {
          const cx = ci & 1 ? x1 : x0
          const cy = ci & 2 ? y1 : y0
          const cz = ci & 4 ? z1 : z0
          const off = ci * 3
          cubeCorners[off] = m0 * cx + m4 * cy + m8 * cz + m12
          cubeCorners[off + 1] = m1 * cx + m5 * cy + m9 * cz + m13
          cubeCorners[off + 2] = m2 * cx + m6 * cy + m10 * cz + m14
        }

        const authoredUv = cube.uv ?? [0, 0]
        if (Array.isArray(authoredUv)) {
          // Box-UV fast path: all 6 faces are drawn with zero intermediate allocations.
          const cubeVertexStart = vertexCount
          writeBoxFaceUvCorners(
            finiteNum(authoredUv[0], 0),
            finiteNum(authoredUv[1], 0),
            sx,
            sy,
            sz,
            cube.mirror ?? boneMirror,
            uvs,
            cubeVertexStart * 2
          )
          let eMinX = Infinity
          let eMinY = Infinity
          let eMinZ = Infinity
          let eMaxX = -Infinity
          let eMaxY = -Infinity
          let eMaxZ = -Infinity
          for (let ci = 0; ci < 24; ci += 3) {
            const px = cubeCorners[ci]!
            const py = cubeCorners[ci + 1]!
            const pz = cubeCorners[ci + 2]!
            if (px < eMinX) eMinX = px
            if (py < eMinY) eMinY = py
            if (pz < eMinZ) eMinZ = pz
            if (px > eMaxX) eMaxX = px
            if (py > eMaxY) eMaxY = py
            if (pz > eMaxZ) eMaxZ = pz
          }
          const ebOff = element * 6
          elements.bounds[ebOff] = eMinX
          elements.bounds[ebOff + 1] = eMinY
          elements.bounds[ebOff + 2] = eMinZ
          elements.bounds[ebOff + 3] = eMaxX
          elements.bounds[ebOff + 4] = eMaxY
          elements.bounds[ebOff + 5] = eMaxZ
          if (eMinX < bMinX) bMinX = eMinX
          if (eMinY < bMinY) bMinY = eMinY
          if (eMinZ < bMinZ) bMinZ = eMinZ
          if (eMaxX > bMaxX) bMaxX = eMaxX
          if (eMaxY > bMaxY) bMaxY = eMaxY
          if (eMaxZ > bMaxZ) bMaxZ = eMaxZ

          for (let direction = 0; direction < 6; direction++) {
            const vertexStart = vertexCount
            const indexStart = indexCount
            const axisOff = FACE_NORMAL_AXIS[direction]! * 3
            const sign = FACE_NORMAL_SIGN[direction]!
            const nx = axes[axisOff]! * sign + 0
            const ny = axes[axisOff + 1]! * sign + 0
            const nz = axes[axisOff + 2]! * sign + 0
            const fcOff = direction * 4
            let pOff = vertexStart * 3
            for (let k = 0; k < 4; k++) {
              const cOff = FACE_CORNER_INDICES[fcOff + k]! * 3
              positions[pOff] = cubeCorners[cOff]!
              positions[pOff + 1] = cubeCorners[cOff + 1]!
              positions[pOff + 2] = cubeCorners[cOff + 2]!
              normals[pOff] = nx
              normals[pOff + 1] = ny
              normals[pOff + 2] = nz
              pOff += 3
              boneIndices[vertexStart + k] = boneIndex
            }
            vertexCount = vertexStart + 4
            indices[indexCount++] = vertexStart
            indices[indexCount++] = vertexStart + 2
            indices[indexCount++] = vertexStart + 1
            indices[indexCount++] = vertexStart + 2
            indices[indexCount++] = vertexStart + 3
            indices[indexCount++] = vertexStart + 1
            const face = faces.count++
            faces.vertexStart[face] = vertexStart
            faces.vertexCount[face] = 4
            faces.indexStart[face] = indexStart
            faces.indexCount[face] = 6
            faces.element[face] = element
            faces.bone[face] = boneIndex
            faces.direction[face] = direction
            faces.uvRotation[face] = 0
            faces.material[face] = 0
          }
          elements.faceCount[element] = 6
        } else {
          // Per-face UV path: only named faces are drawn, still zero per-face object allocation.
          const uvObj = authoredUv as IUVObj
          tempSizeVec[0] = sx
          tempSizeVec[1] = sy
          tempSizeVec[2] = sz
          let eMinX = Infinity
          let eMinY = Infinity
          let eMinZ = Infinity
          let eMaxX = -Infinity
          let eMaxY = -Infinity
          let eMaxZ = -Infinity
          let drawnFaces = 0
          // Report rotations in UV_FACES order, as cubeFaceUvRects does; faces
          // are drawn below in FACE_DEFINITIONS order.
          for (let i = 0; i < UV_FACES.length; i++) {
            const faceName = UV_FACES[i]!
            const config = uvObj[faceName] as IUVConfig | null | undefined
            if (!config || typeof config !== 'object') continue
            if (uvQuarterTurns(config.uv_rotation) !== null) continue
            diagnostics.push({
              code: 'invalid-uv-rotation',
              message: `UV rotation on ${bone.name ?? `bone_${cubeIndex}`} cube ${cubeIndex} ${faceName} must be a 90-degree step`,
              bone: bone.name ?? `bone_${cubeIndex}`,
              cube: cubeIndex,
              face: faceName
            })
          }
          for (let direction = 0; direction < 6; direction++) {
            const faceName = FACE_DEFINITIONS[direction]!.name
            const config = uvObj[faceName] as IUVConfig | null | undefined
            if (!config || typeof config !== 'object') continue
            const rotation = uvQuarterTurns(config.uv_rotation) ?? 0
            const material =
              typeof config.material_instance === 'string'
                ? materialSlot(config.material_instance)
                : 0
            const vertexStart = vertexCount
            const indexStart = indexCount
            writeConfiguredFace(config, faceName, tempSizeVec, rotation, uvs, vertexStart * 2)
            const axisOff = FACE_NORMAL_AXIS[direction]! * 3
            const sign = FACE_NORMAL_SIGN[direction]!
            const nx = axes[axisOff]! * sign + 0
            const ny = axes[axisOff + 1]! * sign + 0
            const nz = axes[axisOff + 2]! * sign + 0
            const fcOff = direction * 4
            let pOff = vertexStart * 3
            for (let k = 0; k < 4; k++) {
              const cOff = FACE_CORNER_INDICES[fcOff + k]! * 3
              const px = cubeCorners[cOff]!
              const py = cubeCorners[cOff + 1]!
              const pz = cubeCorners[cOff + 2]!
              positions[pOff] = px
              positions[pOff + 1] = py
              positions[pOff + 2] = pz
              normals[pOff] = nx
              normals[pOff + 1] = ny
              normals[pOff + 2] = nz
              pOff += 3
              boneIndices[vertexStart + k] = boneIndex
              if (px < eMinX) eMinX = px
              if (py < eMinY) eMinY = py
              if (pz < eMinZ) eMinZ = pz
              if (px > eMaxX) eMaxX = px
              if (py > eMaxY) eMaxY = py
              if (pz > eMaxZ) eMaxZ = pz
            }
            vertexCount = vertexStart + 4
            indices[indexCount++] = vertexStart
            indices[indexCount++] = vertexStart + 2
            indices[indexCount++] = vertexStart + 1
            indices[indexCount++] = vertexStart + 2
            indices[indexCount++] = vertexStart + 3
            indices[indexCount++] = vertexStart + 1
            const face = faces.count++
            faces.vertexStart[face] = vertexStart
            faces.vertexCount[face] = 4
            faces.indexStart[face] = indexStart
            faces.indexCount[face] = 6
            faces.element[face] = element
            faces.bone[face] = boneIndex
            faces.direction[face] = direction
            faces.uvRotation[face] = rotation
            faces.material[face] = material
            drawnFaces++
          }
          if (drawnFaces > 0) {
            const ebOff = element * 6
            elements.bounds[ebOff] = eMinX
            elements.bounds[ebOff + 1] = eMinY
            elements.bounds[ebOff + 2] = eMinZ
            elements.bounds[ebOff + 3] = eMaxX
            elements.bounds[ebOff + 4] = eMaxY
            elements.bounds[ebOff + 5] = eMaxZ
            if (eMinX < bMinX) bMinX = eMinX
            if (eMinY < bMinY) bMinY = eMinY
            if (eMinZ < bMinZ) bMinZ = eMinZ
            if (eMaxX > bMaxX) bMaxX = eMaxX
            if (eMaxY > bMaxY) bMaxY = eMaxY
            if (eMaxZ > bMaxZ) bMaxZ = eMaxZ
            elements.faceCount[element] = drawnFaces
          }
        }
      }
    }

    const poly = bone.poly_mesh
    if (poly) {
      const element = startElement(ELEMENT_POLY_MESH, boneIndex, -1)
      if (!Array.isArray(poly.polys)) {
        diagnostics.push({
          code: 'invalid-poly-mesh',
          message: `Unsupported poly_mesh encoding on ${boneName}`,
          bone: boneName
        })
      } else {
        const [width, height] = textureSize
        for (const polygon of poly.polys) {
          if (!Array.isArray(polygon) || (polygon.length !== 3 && polygon.length !== 4)) {
            diagnostics.push({
              code: 'invalid-poly-mesh',
              message: `poly_mesh faces must be triangles or quads on ${boneName}`,
              bone: boneName
            })
            continue
          }
          // Validate every corner first, so a bad index adds no vertices.
          const valid = polygon.every(
            tuple =>
              Array.isArray(tuple) &&
              poly.positions?.[tuple[0]] &&
              poly.normals?.[tuple[1]] &&
              poly.uvs?.[tuple[2]]
          )
          if (!valid) {
            diagnostics.push({
              code: 'invalid-index',
              message: `Invalid poly_mesh index on ${boneName}`,
              bone: boneName
            })
            continue
          }
          const vertexStart = vertexCount
          const indexStart = indexCount
          for (const tuple of polygon) {
            const [x, y, z] = bedrockToViewerPosition(finiteVec3(poly.positions![tuple[0]]))
            const [nx, ny, nz] = bedrockToViewerPosition(finiteVec3(poly.normals![tuple[1]]))
            const uv = poly.uvs![tuple[2]]!
            pushVertex(
              boneMatrix,
              x,
              y,
              z,
              nx,
              ny,
              nz,
              poly.normalized_uvs ? uv[0] * width : uv[0],
              poly.normalized_uvs ? uv[1] * height : uv[1],
              boneIndex,
              element
            )
          }
          indices[indexCount++] = vertexStart
          indices[indexCount++] = vertexStart + 1
          indices[indexCount++] = vertexStart + 2
          if (polygon.length === 4) {
            indices[indexCount++] = vertexStart
            indices[indexCount++] = vertexStart + 2
            indices[indexCount++] = vertexStart + 3
          }
          pushFace(
            element,
            boneIndex,
            vertexStart,
            polygon.length,
            indexStart,
            POLYGON_DIRECTION,
            0,
            0
          )
        }
      }
    }
  }

  return {
    textureSize,
    positions: trimmed(positions, vertexCount * 3),
    normals: trimmed(normals, vertexCount * 3),
    uvs: trimmed(uvs, vertexCount * 2),
    indices: trimmed(indices, indexCount),
    boneIndices: trimmed(boneIndices, vertexCount),
    bones,
    faces: trimmedFaces(faces),
    elements: trimmedElements(elements),
    materialInstances,
    locators: compileLocators(source, bones),
    bounds: Number.isFinite(bMinX)
      ? { min: [bMinX, bMinY, bMinZ], max: [bMaxX, bMaxY, bMaxZ] }
      : { min: [0, 0, 0], max: [0, 0, 0] },
    diagnostics
  }
}

const EMPTY_BOUNDS = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]

/** `array` cut to `length`, copied only when the capacity was not all used. */
function trimmed<
  T extends Float32Array | Float64Array | Uint8Array | Uint16Array | Uint32Array | Int32Array
>(array: T, length: number): T {
  return (array.length === length ? array : array.slice(0, length)) as T
}

function trimmedFaces(faces: CompiledFaces): CompiledFaces {
  const count = faces.count
  return {
    count,
    vertexStart: trimmed(faces.vertexStart, count),
    vertexCount: trimmed(faces.vertexCount, count),
    indexStart: trimmed(faces.indexStart, count),
    indexCount: trimmed(faces.indexCount, count),
    element: trimmed(faces.element, count),
    bone: trimmed(faces.bone, count),
    direction: trimmed(faces.direction, count),
    uvRotation: trimmed(faces.uvRotation, count),
    material: trimmed(faces.material, count)
  }
}

function trimmedElements(elements: CompiledElements): CompiledElements {
  const count = elements.count
  return {
    count,
    kind: trimmed(elements.kind, count),
    bone: trimmed(elements.bone, count),
    cube: trimmed(elements.cube, count),
    firstFace: trimmed(elements.firstFace, count),
    faceCount: trimmed(elements.faceCount, count),
    bounds: trimmed(elements.bounds, count * 6)
  }
}

/**
 * Rigid skinning: every vertex belongs to exactly one bone, so the shader
 * reads one bone index and one matrix instead of Three's four weighted
 * influences. Bone matrices and per-bone state (visibility) live in two
 * float textures the CPU rewrites per pose; hiding a part is one texel write.
 */
import type { ElementRayIndex } from './rayIndex'
import {
  BackSide,
  Box3,
  type BufferGeometry,
  type Camera,
  DataTexture,
  DoubleSide,
  FloatType,
  type Group,
  type Intersection,
  type Material,
  Matrix3,
  Matrix4,
  Mesh,
  NearestFilter,
  type Object3D,
  Ray,
  type Raycaster,
  RGBAFormat,
  type Scene,
  Triangle,
  Vector2,
  Vector3,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer
} from 'three'

/** Texels per row of the rig textures; 1024 bones fit one row of matrices. */
const ROW = 4096

/** The per-bone transforms and state a rig's meshes read. */
export class RigTextures {
  readonly boneCount: number
  /** Four texels (columns) per bone: the model-space skin matrix. */
  readonly matrices: DataTexture
  /** One texel per bone: x = visible (1) or hidden (0). */
  readonly state: DataTexture
  private readonly matrixData: Float32Array
  private readonly stateData: Float32Array
  private readonly inverseBind: Matrix4[]
  private readonly scratch = new Matrix4()
  private readonly meshInverse = new Matrix4()
  /** Bumped whenever the matrices change, so posed bounds know they are stale. */
  version = 0
  private frame = -1

  constructor(
    private readonly bones: readonly Object3D[],
    inverseBindMatrices: readonly ArrayLike<number>[],
    private readonly root: Group
  ) {
    this.boneCount = bones.length
    this.inverseBind = inverseBindMatrices.map(matrix =>
      new Matrix4().fromArray(matrix as number[])
    )
    ;[this.matrices, this.matrixData] = floatTexture(this.boneCount * 4)
    ;[this.state, this.stateData] = floatTexture(this.boneCount)
    for (let bone = 0; bone < this.boneCount; bone++) this.stateData[bone * 4] = 1
    this.update()
  }

  /** The skin matrix of `bone`: bind-pose model space to posed model space. */
  boneMatrix(bone: number, target: Matrix4): Matrix4 {
    return target.fromArray(this.matrixData, bone * 16)
  }

  /** Replace a bone's inverse bind matrix after a bind-pose edit. */
  setInverseBind(bone: number, matrix: ArrayLike<number>) {
    this.inverseBind[bone]?.fromArray(matrix as number[])
  }

  isVisible(bone: number): boolean {
    return this.stateData[bone * 4] !== 0
  }

  /** Show or hide `bone`'s own faces; returns whether anything changed. */
  setVisible(bone: number, visible: boolean): boolean {
    if (bone < 0 || bone >= this.boneCount || this.isVisible(bone) === visible) return false
    this.stateData[bone * 4] = visible ? 1 : 0
    this.state.needsUpdate = true
    return true
  }

  /**
   * Recompute every skin matrix from the bones' world matrices, relative to
   * the rig's root, at most once per rendered frame (`frame`, the renderer's
   * frame counter); without one, always.
   */
  update(frame?: number) {
    if (frame !== undefined) {
      if (frame === this.frame) return
      this.frame = frame
    }
    this.meshInverse.copy(this.root.matrixWorld).invert()
    const data = this.matrixData
    const scratch = this.scratch
    const elems = scratch.elements
    let changed = false
    for (let bone = 0; bone < this.boneCount; bone++) {
      scratch
        .multiplyMatrices(this.meshInverse, this.bones[bone]!.matrixWorld)
        .multiply(this.inverseBind[bone]!)
      const base = bone * 16
      for (let i = 0; i < 16; i++) {
        const value = elems[i]!
        if (data[base + i] !== value) {
          data[base + i] = value
          changed = true
        }
      }
    }
    if (changed) {
      this.matrices.needsUpdate = true
      this.version++
    }
  }

  dispose() {
    this.matrices.dispose()
    this.state.dispose()
  }
}

/** A float texture of at least `texels` texels, `ROW` wide once it wraps. */
function floatTexture(texels: number): [DataTexture, Float32Array] {
  const count = Math.max(1, texels)
  const width = Math.min(ROW, count)
  const height = Math.ceil(count / ROW)
  const data = new Float32Array(width * height * 4)
  const texture = new DataTexture(data, width, height, RGBAFormat, FloatType)
  texture.magFilter = NearestFilter
  texture.minFilter = NearestFilter
  texture.generateMipmaps = false
  texture.needsUpdate = true
  return [texture, data]
}

/** Uniforms a rigid material reads; meshes point them at their rig. */
export type RigUniforms = {
  rigMatrices: { value: DataTexture | null }
  rigState: { value: DataTexture | null }
}

export function createRigUniforms(): RigUniforms {
  return { rigMatrices: { value: null }, rigState: { value: null } }
}

/** Declarations: the bone attribute, the rig textures and their readers. */
export const RIG_PARS_VERTEX = /* glsl */ `
attribute float rigBone;
uniform highp sampler2D rigMatrices;
uniform highp sampler2D rigState;

ivec2 rigTexel(int index) {
	return ivec2(index % ${ROW}, index / ${ROW});
}

mat4 rigBoneMatrix(int bone) {
	return mat4(
		texelFetch(rigMatrices, rigTexel(bone * 4), 0),
		texelFetch(rigMatrices, rigTexel(bone * 4 + 1), 0),
		texelFetch(rigMatrices, rigTexel(bone * 4 + 2), 0),
		texelFetch(rigMatrices, rigTexel(bone * 4 + 3), 0)
	);
}

bool rigVisible(int bone) {
	return texelFetch(rigState, rigTexel(bone), 0).x != 0.0;
}
`

/**
 * Moves a hidden bone's vertices onto one point outside the clip volume, so
 * its triangles are degenerate and clipped before rasterization.
 */
export const RIG_HIDE_VERTEX = /* glsl */ `
	if (!rigVisible(int(rigBone))) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
`

const RIGID_PATCHED = Symbol('rigid material')

/**
 * Teach a built-in material (lines, basic meshes) rigid skinning: positions
 * and normals go through the vertex's bone matrix, and hidden bones are
 * clipped. Idempotent; returns the material's rig uniforms.
 */
export function useRigidSkinning(material: Material): RigUniforms {
  const patched = material as Material & { [RIGID_PATCHED]?: RigUniforms }
  const existing = patched[RIGID_PATCHED] ?? material.userData.rigUniforms
  if (existing) return existing as RigUniforms
  const uniforms = createRigUniforms()
  patched[RIGID_PATCHED] = uniforms
  material.userData.rigUniforms = uniforms
  const previous = material.onBeforeCompile.bind(material)
  material.onBeforeCompile = (shader: WebGLProgramParametersWithUniforms, renderer) => {
    previous(shader, renderer)
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = patchVertexShader(shader.vertexShader)
  }
  const cacheKey = material.customProgramCacheKey.bind(material)
  material.customProgramCacheKey = () => `${cacheKey()}|rigid`
  material.needsUpdate = true
  return uniforms
}

function patchVertexShader(source: string): string {
  let shader = source.replace('#include <common>', `#include <common>\n${RIG_PARS_VERTEX}`)
  shader = shader.replace(
    /void\s+main\s*\(\s*\)\s*\{/,
    match => `${match}\n\tmat4 rigMatrix = rigBoneMatrix(int(rigBone));`
  )
  shader = shader.replace(
    '#include <beginnormal_vertex>',
    '#include <beginnormal_vertex>\n\tobjectNormal = mat3(rigMatrix) * objectNormal;'
  )
  shader = shader.replace(
    '#include <begin_vertex>',
    '#include <begin_vertex>\n\ttransformed = (rigMatrix * vec4(transformed, 1.0)).xyz;'
  )
  const end = shader.lastIndexOf('}')
  return `${shader.slice(0, end)}${RIG_HIDE_VERTEX}${shader.slice(end)}`
}

/** The rig uniforms of a material: its own (entity shader) or a patch's. */
function rigUniformsOf(material: Material): RigUniforms {
  const own = (material as { uniforms?: Partial<RigUniforms> }).uniforms
  if (own?.rigMatrices && own.rigState) return own as RigUniforms
  return useRigidSkinning(material)
}

const BOX_SLACK = 1e-4
const _vertex = new Vector3()
const _matrix = new Matrix4()
const _normalMatrix = new Matrix3()
const _boneWorld = new Matrix4()
const _boneInverse = new Matrix4()
const _localRay = new Ray()
const _box = new Box3()
const _vA = new Vector3()
const _vB = new Vector3()
const _vC = new Vector3()
const _hitLocal = new Vector3()
const _hitWorld = new Vector3()
const _uvA = new Vector2()
const _uvB = new Vector2()
const _uvC = new Vector2()

/**
 * A mesh drawn through a rig. CPU queries (raycast, precise bounds) pose
 * vertices with the same matrices the shader reads, and skip hidden bones.
 */
export class RigidMesh extends Mesh {
  /** Set by the owner; without it the mesh is not pickable by ray. */
  rayIndex?: ElementRayIndex

  constructor(
    geometry: BufferGeometry,
    material: Material | Material[],
    /** Replaced when the owner rebuilds its rig and reuses this mesh. */
    public rig: RigTextures
  ) {
    super(geometry, material)
    this.frustumCulled = false
  }

  override onBeforeRender(
    renderer: WebGLRenderer,
    _scene: Scene,
    _camera: Camera,
    _geometry: BufferGeometry,
    material: Material
  ) {
    this.rig.update(renderer.info.render.frame)
    const uniforms = rigUniformsOf(material)
    if (uniforms.rigMatrices.value !== this.rig.matrices) {
      uniforms.rigMatrices.value = this.rig.matrices
      uniforms.rigState.value = this.rig.state
      // Shader materials upload on request; built-in ones whenever the
      // renderer switches to them, which a rig change always follows.
      ;(material as { uniformsNeedUpdate?: boolean }).uniformsNeedUpdate = true
    }
  }

  override getVertexPosition(index: number, target: Vector3): Vector3 {
    super.getVertexPosition(index, target)
    const bone = this.geometry.getAttribute('rigBone')?.getX(index) ?? 0
    return target.applyMatrix4(this.rig.boneMatrix(bone, _matrix))
  }

  /** Grow `box` by the posed vertices of visible bones, in world space. */
  expandByVisible(box: Box3): Box3 {
    this.rig.update()
    const position = this.geometry.getAttribute('position')
    const bones = this.geometry.getAttribute('rigBone')
    for (let vertex = 0; vertex < position.count; vertex++) {
      if (bones && !this.rig.isVisible(bones.getX(vertex))) continue
      box.expandByPoint(this.getVertexPosition(vertex, _vertex).applyMatrix4(this.matrixWorld))
    }
    return box
  }

  /**
   * Ray tests in each visible bone's bind-pose space: transforms the ray once
   * per bone instead of transforming every vertex, culling against per-bone
   * bind-pose AABBs before testing triangles.
   */
  override raycast(raycaster: Raycaster, intersects: Intersection[]) {
    this.rig.update()
    const geometry = this.geometry
    const position = geometry.getAttribute('position')
    const rayIndex = this.rayIndex
    if (!position || !this.material || !rayIndex) return
    const indexAttr = geometry.getIndex()
    const uvAttr = geometry.getAttribute('uv')
    const posArr = position.array
    const idxArr = indexAttr ? indexAttr.array : null
    const uvArr = uvAttr ? uvAttr.array : null
    const material = this.material
    const isMultiMaterial = Array.isArray(material)
    const groups = geometry.groups
    const singleSide = isMultiMaterial ? DoubleSide : material.side
    const ray = raycaster.ray
    const near = raycaster.near
    const far = raycaster.far
    const { boneCount, boneStart, boneElements, faceTriangleStart } = rayIndex
    const { elements, faces } = rayIndex.compiled
    const bounds = elements.bounds

    for (let bone = 0; bone < boneCount; bone++) {
      const start = boneStart[bone]!
      const end = boneStart[bone + 1]!
      if (start === end || !this.rig.isVisible(bone)) continue

      _boneWorld.multiplyMatrices(this.matrixWorld, this.rig.boneMatrix(bone, _matrix))
      const det = _boneWorld.determinant()
      if (Math.abs(det) < 1e-12) continue
      const flipped = det < 0
      const boneFlipped = _matrix.determinant() < 0
      _boneInverse.copy(_boneWorld).invert()
      _localRay.copy(ray).applyMatrix4(_boneInverse)

      for (let slot = start; slot < end; slot++) {
        const element = boneElements[slot]!
        const at = element * 6
        // Bounds are float64 of the float32 positions: slack keeps edge hits.
        _box.min.set(
          bounds[at]! - BOX_SLACK,
          bounds[at + 1]! - BOX_SLACK,
          bounds[at + 2]! - BOX_SLACK
        )
        _box.max.set(
          bounds[at + 3]! + BOX_SLACK,
          bounds[at + 4]! + BOX_SLACK,
          bounds[at + 5]! + BOX_SLACK
        )
        if (!_localRay.intersectsBox(_box)) continue
        const firstFace = elements.firstFace[element]!
        const lastFace = firstFace + elements.faceCount[element]!
        for (let face = firstFace; face < lastFace; face++) {
          const firstTriangle = faceTriangleStart[face]!
          const lastTriangle = firstTriangle + faces.indexCount[face]! / 3
          for (let faceIndex = firstTriangle; faceIndex < lastTriangle; faceIndex++) {
            const baseVertex = faceIndex * 3
            let matIndex = 0
            let side = singleSide
            if (isMultiMaterial) {
              let found = false
              for (let g = 0; g < groups.length; g++) {
                const group = groups[g]!
                if (baseVertex >= group.start && baseVertex < group.start + group.count) {
                  matIndex = group.materialIndex ?? 0
                  const mat = material[matIndex]
                  if (mat) {
                    side = mat.side
                    found = true
                  }
                  break
                }
              }
              if (!found) continue
            }

            const a = idxArr ? idxArr[baseVertex]! : baseVertex
            const b = idxArr ? idxArr[baseVertex + 1]! : baseVertex + 1
            const c = idxArr ? idxArr[baseVertex + 2]! : baseVertex + 2
            const a3 = a * 3
            const b3 = b * 3
            const c3 = c * 3
            _vA.set(posArr[a3]!, posArr[a3 + 1]!, posArr[a3 + 2]!)
            _vB.set(posArr[b3]!, posArr[b3 + 1]!, posArr[b3 + 2]!)
            _vC.set(posArr[c3]!, posArr[c3 + 1]!, posArr[c3 + 2]!)

            let hit: Vector3 | null
            if (side === DoubleSide) {
              hit = _localRay.intersectTriangle(_vA, _vB, _vC, false, _hitLocal)
            } else if ((side === BackSide) !== flipped) {
              hit = _localRay.intersectTriangle(_vC, _vB, _vA, true, _hitLocal)
            } else {
              hit = _localRay.intersectTriangle(_vA, _vB, _vC, true, _hitLocal)
            }
            if (!hit) continue

            _hitWorld.copy(_hitLocal).applyMatrix4(_boneWorld)
            const distance = ray.origin.distanceTo(_hitWorld)
            if (distance < near || distance > far) continue

            const normal = new Vector3()
            // Three reports face normals in the mesh's local (here: posed) space;
            // a mirroring bone matrix reverses the winding.
            Triangle.getNormal(_vA, _vB, _vC, normal).applyNormalMatrix(
              _normalMatrix.getNormalMatrix(_matrix)
            )
            if (boneFlipped) normal.negate()
            const intersection: Intersection = {
              distance,
              point: _hitWorld.clone(),
              object: this,
              face: { a, b, c, normal, materialIndex: matIndex },
              faceIndex
            }
            if (uvArr) {
              const a2 = a * 2
              const b2 = b * 2
              const c2 = c * 2
              _uvA.set(uvArr[a2]!, uvArr[a2 + 1]!)
              _uvB.set(uvArr[b2]!, uvArr[b2 + 1]!)
              _uvC.set(uvArr[c2]!, uvArr[c2 + 1]!)
              const uv = Triangle.getInterpolation(
                _hitLocal,
                _vA,
                _vB,
                _vC,
                _uvA,
                _uvB,
                _uvC,
                new Vector2()
              )
              if (uv) intersection.uv = uv
            }
            intersects.push(intersection)
          }
        }
      }
    }
  }

  /** Bring the rig to the current bones, for callers measuring posed bounds. */
  updatePose() {
    this.rig.update()
  }
}

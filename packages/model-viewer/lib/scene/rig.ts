import { Skeleton } from './skeleton'
/**
 * Rigid skinning: every vertex belongs to exactly one bone, so the shader
 * reads one bone index and one matrix per vertex. Three RGBA texels hold the affine transform, one byte the visibility.
 */
import { packAffine, writeSkinMatrix, POSE_FLOATS } from '@salpland/pyrosome/pose'
import type { ElementRayIndex } from './rayIndex'
import {
  BackSide,
  type Box3,
  type BufferGeometry,
  DoubleSide,
  type Group,
  type Intersection,
  type Material,
  Matrix3,
  Matrix4,
  Mesh,
  type Object3D,
  Ray,
  type Raycaster,
  Triangle,
  Vector2,
  Vector3
} from '@salpland/scene'

/** Texels per row of the rig textures; matrix fetches may cross a row boundary. */
const ROW = 4096

/** The per-bone transforms and state a rig's meshes read. */
export class RigPose {
  readonly boneCount: number
  readonly matrices: Float32Array<ArrayBuffer>
  readonly visibility: Uint8Array<ArrayBuffer>
  poseStart = 0
  poseEnd = 0
  stateSlot = 0
  stateVersion = 0
  private readonly inverseBind: Float64Array
  private scratch?: Matrix4
  private meshInverse?: Matrix4
  /** Bumped whenever the matrices change, so posed bounds know they are stale. */
  version = 0
  private frame = -1

  constructor(
    private readonly bones: readonly Object3D[],
    inverseBindMatrices: readonly ArrayLike<number>[],
    private readonly root: Group
  ) {
    this.boneCount = bones.length
    this.inverseBind = new Float64Array(this.boneCount * POSE_FLOATS)
    for (let i = 0; i < this.boneCount; i++) this.setInverseBind(i, inverseBindMatrices[i]!)
    const texels = Math.max(1, this.boneCount * 3)
    const width = Math.min(ROW, texels),
      height = Math.ceil(texels / ROW)
    this.matrices = new Float32Array(width * height * 4)
    const stateWidth = Math.max(1, Math.min(ROW, this.boneCount))
    const stateHeight = Math.max(1, Math.ceil(this.boneCount / ROW))
    this.visibility = new Uint8Array(stateWidth * stateHeight).fill(255)
    this.update()
  }

  /** The skin matrix of `bone`: bind-pose model space to posed model space. */
  boneMatrix(bone: number, target: Matrix4): Matrix4 {
    const m = this.matrices,
      i = bone * POSE_FLOATS
    return target.set(
      m[i]!,
      m[i + 4]!,
      m[i + 8]!,
      m[i + 3]!,
      m[i + 1]!,
      m[i + 5]!,
      m[i + 9]!,
      m[i + 7]!,
      m[i + 2]!,
      m[i + 6]!,
      m[i + 10]!,
      m[i + 11]!,
      0,
      0,
      0,
      1
    )
  }

  /** Replace a bone's inverse bind matrix after a bind-pose edit. */
  setInverseBind(bone: number, matrix: ArrayLike<number>) {
    if (this.root instanceof Skeleton && !this.root.external) this.root.world.add(bone)
    packAffine(this.inverseBind, bone * POSE_FLOATS, matrix)
  }

  isVisible(bone: number): boolean {
    return this.visibility[bone] !== 0
  }

  /** Show or hide `bone`'s own faces; returns whether anything changed. */
  setVisible(bone: number, visible: boolean): boolean {
    if (bone < 0 || bone >= this.boneCount || this.isVisible(bone) === visible) return false
    this.visibility[bone] = visible ? 255 : 0
    this.stateSlot = bone
    this.stateVersion++
    return true
  }

  /**
   * Recompute changed skin matrices from the bones' world matrices, relative to
   * the rig's root, at most once per rendered frame (`frame`, the renderer's
   * frame counter); without one, always.
   */
  update(frame?: number) {
    if (frame !== undefined) {
      if (frame === this.frame) return
      this.frame = frame
    }
    const root = this.root.matrixWorld
    let identity = true
    for (let i = 0; i < 16; i++)
      if (root.elements[i] !== +(i % 5 === 0)) {
        identity = false
        break
      }
    if (!identity) (this.meshInverse ??= new Matrix4()).copy(root).invert()
    const data = this.matrices
    const dirty = this.root instanceof Skeleton && !this.root.external ? this.root.world : undefined
    const count = dirty?.count ?? this.boneCount
    let first = this.boneCount,
      end = 0
    for (let i = 0; i < count; i++) {
      const bone = dirty ? dirty.indices[i]! : i
      const world = this.bones[bone]!.matrixWorld
      const elems = identity
        ? world.elements
        : (this.scratch ??= new Matrix4()).multiplyMatrices(this.meshInverse!, world).elements
      if (writeSkinMatrix(data, bone * POSE_FLOATS, elems, this.inverseBind)) {
        if (bone < first) first = bone
        if (bone >= end) end = bone + 1
      }
    }
    dirty?.clear()
    if (end) {
      this.poseStart = first * POSE_FLOATS
      this.poseEnd = end * POSE_FLOATS
      this.version++
    }
  }
}

const BOX_SLACK = 1e-4
const _vertex = new Vector3()
const _matrix = new Matrix4()
const _normalMatrix = new Matrix3()
const _boneWorld = new Matrix4()
const _boneInverse = new Matrix4()
const _localRay = new Ray()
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
  packed?: ReturnType<typeof import('./packedRig').packRig>
  /** Set by the owner; without it the mesh is not pickable by ray. */
  rayIndex?: ElementRayIndex

  constructor(
    geometry: BufferGeometry,
    material: Material | Material[],
    /** Replaced when the owner rebuilds its rig and reuses this mesh. */
    public rig: RigPose
  ) {
    super(geometry, material)
    this.frustumCulled = false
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
    let last = -1,
      visible = true
    for (let vertex = 0; vertex < position.count; vertex++) {
      const bone = bones ? bones.getX(vertex) : 0
      if (bone !== last) {
        last = bone
        visible = !bones || this.rig.isVisible(bone)
        if (visible) this.rig.boneMatrix(bone, _matrix)
      }
      if (!visible) continue
      super.getVertexPosition(vertex, _vertex)
      box.expandByPoint(_vertex.applyMatrix4(_matrix).applyMatrix4(this.matrixWorld))
    }
    return box
  }

  /**
   * Ray tests in each visible bone's bind-pose space: transforms the ray once
   * per bone instead of transforming every vertex, culling against per-bone
   * bind-pose AABBs before testing triangles.
   */
  override raycast(raycaster: Raycaster, intersects: Intersection[]) {
    this.traceFaces(raycaster.ray, raycaster.near, raycaster.far, intersects)
  }

  /** No hit objects, normals, UVs, sorting or GPU readback for pointer motion. */
  traceFaces(
    ray: Ray,
    near: number,
    far: number,
    intersects?: Intersection[],
    result?: { distance: number; texel?: Vector2 }
  ): number | null {
    let best: number | null = null
    let triangle = -1
    this.rig.update()
    const geometry = this.geometry
    const position = geometry.getAttribute('position')
    const rayIndex = this.rayIndex
    if (!position || !this.material || !rayIndex) return null
    const indexAttr = geometry.getIndex()
    const uvAttr = geometry.getAttribute('uv')
    const posArr = position.array
    const idxArr = indexAttr ? indexAttr.array : null
    const uvArr = uvAttr ? uvAttr.array : null
    const material = this.material
    const isMultiMaterial = Array.isArray(material)
    const groups = geometry.groups
    const singleSide = isMultiMaterial || !intersects ? DoubleSide : material.side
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

      // Slab intersection. Preselect near/far lanes once per bone. For
      // parallel rays a boundary product can be NaN, so only tighten on
      // an ordered comparison, leaving that side of the slab unbounded.
      const ox = _localRay.origin.x,
        oy = _localRay.origin.y,
        oz = _localRay.origin.z
      const ix = 1 / _localRay.direction.x,
        iy = 1 / _localRay.direction.y,
        iz = 1 / _localRay.direction.z
      const nx = ix < 0 ? 3 : 0,
        ny = iy < 0 ? 4 : 1,
        nz = iz < 0 ? 5 : 2
      const sx = ix < 0 ? BOX_SLACK : -BOX_SLACK
      const sy = iy < 0 ? BOX_SLACK : -BOX_SLACK
      const sz = iz < 0 ? BOX_SLACK : -BOX_SLACK
      for (let slot = start; slot < end; slot++) {
        const element = boneElements ? boneElements[slot]! : slot
        const at = element * 6
        const x0 = (bounds[at + nx]! + sx - ox) * ix,
          x1 = (bounds[at + 3 - nx]! - sx - ox) * ix
        if (x1 < 0) continue
        let enter = x0 > 0 ? x0 : 0,
          exit = x1 < Infinity ? x1 : Infinity
        const y0 = (bounds[at + ny]! + sy - oy) * iy,
          y1 = (bounds[at + 5 - ny]! - sy - oy) * iy
        if (y0 > exit || y1 < enter) continue
        if (y0 > enter) enter = y0
        if (y1 < exit) exit = y1
        if (
          (bounds[at + nz]! + sz - oz) * iz > exit ||
          (bounds[at + 7 - nz]! - sz - oz) * iz < enter
        )
          continue
        const firstFace = elements.firstFace[element]!
        const lastFace = firstFace + elements.faceCount[element]!
        for (let face = firstFace; face < lastFace; face++) {
          const firstTriangle = faceTriangleStart[face]!
          const lastTriangle = firstTriangle + faces.indexCount[face]! / 3
          for (let faceIndex = firstTriangle; faceIndex < lastTriangle; faceIndex++) {
            const baseVertex = faceIndex * 3
            let matIndex = 0
            let side = singleSide
            if (isMultiMaterial && intersects) {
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

            if (!intersects) {
              // Equal-depth fragments resolve to the later triangle (LEQUAL).
              if (distance < far || faceIndex > triangle) {
                best = face
                far = distance
                triangle = faceIndex
                if (result) {
                  result.distance = distance
                  if (result.texel) {
                    const uv = rayIndex.compiled.uvs
                    _uvA.fromArray(uv, a * 2)
                    _uvB.fromArray(uv, b * 2)
                    _uvC.fromArray(uv, c * 2)
                    Triangle.getInterpolation(
                      _hitLocal,
                      _vA,
                      _vB,
                      _vC,
                      _uvA,
                      _uvB,
                      _uvC,
                      result.texel
                    )
                  }
                }
              }
              continue
            }
            const normal = new Vector3()
            // Report face normals in the mesh's local (here: posed) space;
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
    return best
  }

  /** Bring the rig to the current bones, for callers measuring posed bounds. */
  updatePose() {
    this.rig.update()
  }
}

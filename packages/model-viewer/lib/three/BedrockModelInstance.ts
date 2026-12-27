import {
  Bone,
  Box3,
  BufferAttribute,
  BufferGeometry,
  Group,
  Material,
  Matrix4,
  MeshBasicMaterial,
  Object3D,
  Triangle,
  Vector2,
  Vector3,
  type Ray
} from 'three'
import type { Intersection } from 'three'
import { compileBedrockGeometry } from '../core/geometryCompiler'
import { compileCubePatches } from '../core/compileCubePatches'
import { ElementBoundsIndex } from './ElementBoundsIndex'
import { BorrowedAttributesGeometry } from './BorrowedAttributesGeometry'
import { RigTextures, RigidMesh } from './rig'
import { PICK_LAYER } from './gpuPicker'
import { MaterialRanges } from './materialRanges'
import { buildElementRayIndex } from './rayIndex'
import {
  ELEMENT_CUBE,
  FACE_DIRECTIONS,
  POLYGON_DIRECTION,
  type BedrockFace,
  type CompiledBedrockGeometry
} from '../core/types'
import type { IGeoSchema } from '../Schema/Model'

export type BedrockMaterialBinding = {
  material: Material
  /** Host-owned stable key used to batch equivalent aliases. */
  key?: string
  alphaMode?: 'cutout' | 'blend'
  cutoutThreshold?: number
  emissive?: boolean
  tint?: readonly [number, number, number] | null
}

/**
 * The material drawing `face`, a row of `geometry`'s face table. It is asked
 * once per run of an element's faces that share a material instance, and its
 * answer binds the whole run.
 */
export type BedrockMaterialResolver = (
  materialInstance: string | null,
  face: number,
  geometry: CompiledBedrockGeometry
) => BedrockMaterialBinding

export type GeometryChange =
  | { kind: 'cube-uv'; bone: string; cube: number }
  | { kind: 'cube-geometry'; bone: string; cube: number }
  | { kind: 'bone-transform'; bone: string }
  | { kind: 'bone-hierarchy'; bone: string }
  | { kind: 'locator'; bone: string; locator: string }
  | { kind: 'topology' }

export type BedrockModelHit = {
  bone: string
  cube: number | null
  face: BedrockFace | null
  materialInstance: string | null
}

const fallbackMaterial = new MeshBasicMaterial({ color: 0xffffff })

function defaultResolver(): BedrockMaterialBinding {
  return { material: fallbackMaterial, key: 'default', alphaMode: 'cutout' }
}

function isCompiledGeometry(
  source: IGeoSchema | CompiledBedrockGeometry
): source is CompiledBedrockGeometry {
  return (
    'positions' in source &&
    source.positions instanceof Float32Array &&
    source.indices instanceof Uint32Array &&
    source.boneIndices instanceof Uint16Array
  )
}

function normalizedUvs(compiled: CompiledBedrockGeometry): Float32Array {
  const [width, height] = compiled.textureSize
  const result = new Float32Array(compiled.uvs.length)
  for (let index = 0; index < compiled.uvs.length; index += 2) {
    result[index] = compiled.uvs[index]! / width
    result[index + 1] = 1 - compiled.uvs[index + 1]! / height
  }
  return result
}

/** The face each vertex belongs to; faces own their vertices. */
function vertexFaces(compiled: CompiledBedrockGeometry): Uint32Array {
  const result = new Uint32Array(compiled.boneIndices.length)
  const { faces } = compiled
  for (let face = 0; face < faces.count; face++)
    result.fill(face, faces.vertexStart[face]!, faces.vertexStart[face]! + faces.vertexCount[face]!)
  return result
}

/** Retain a sorted disjoint union until Three consumes the next upload. */
function appendUpdateRange(attribute: BufferAttribute, start: number, count: number) {
  const ranges = attribute.updateRanges
  const last = ranges.at(-1)
  if (!last || start > last.start + last.count) {
    attribute.addUpdateRange(start, count)
    return
  }
  if (start >= last.start) {
    last.count = Math.max(last.count, start + count - last.start)
    return
  }
  let first = 0
  while (first < ranges.length && ranges[first]!.start + ranges[first]!.count < start) first++
  let stop = first
  let end = start + count
  while (stop < ranges.length && ranges[stop]!.start <= end) {
    start = Math.min(start, ranges[stop]!.start)
    end = Math.max(end, ranges[stop]!.start + ranges[stop]!.count)
    stop++
  }
  ranges.splice(first, stop - first, { start, count: end - start })
}

/**
 * Three.js adapter for the renderer-independent compiler output.
 *
 * One mesh draws every face: its index buffer is ordered into draw ranges by
 * resolved material (cutout first, then blend), one geometry group each, and
 * a material change re-sorts that buffer (see {@link MaterialRanges}). It is skinned
 * rigidly through one {@link RigTextures}: one bone per vertex, and hiding a
 * bone writes one texel instead of rebuilding meshes.
 */
export class BedrockModelInstance {
  readonly root = new Group()
  private compiled: CompiledBedrockGeometry
  private resolver: BedrockMaterialResolver
  private mesh: RigidMesh | null = null
  private pickable = true

  /**
   * Leave the instance out of GPU picking. Picked face ids are read against
   * the edited model's faces, so only it may be picked; an extra pass is not.
   */
  setPickable(pickable: boolean) {
    this.pickable = pickable
    if (pickable) this.mesh?.layers.enable(PICK_LAYER)
    else this.mesh?.layers.disable(PICK_LAYER)
  }
  private geometry: BufferGeometry | null = null
  private ranges: MaterialRanges<Material> | null = null
  private bones: Bone[] = []
  private rig: RigTextures | null = null
  private hiddenBoneIndices = new Set<number>()
  private cubeElementIndices = new Map<number, Map<number, number>>()
  private materialLayoutReady = false
  /** Bones by name, rebuilt with the skeleton; a rebuild replaces both maps. */
  private bonesByName: ReadonlyMap<string, Bone> = new Map()
  private boneNameIndices: ReadonlyMap<string, number> = new Map()
  private geometryBounds?: ElementBoundsIndex
  private localGeometryEligible?: boolean
  private disposed = false

  constructor(
    source: IGeoSchema | CompiledBedrockGeometry,
    resolver: BedrockMaterialResolver = defaultResolver,
    /** The resolver reads face directions, so faces of one instance may differ. */
    private readonly bindByDirection = false
  ) {
    this.resolver = resolver
    this.compiled = isCompiledGeometry(source) ? source : compileBedrockGeometry(source)
    this.root.name = isCompiledGeometry(source)
      ? 'bedrock-model'
      : (source.description?.identifier ?? 'bedrock-model')
    this.rebuild()
  }

  get data(): CompiledBedrockGeometry {
    return this.compiled
  }

  get object(): Object3D {
    return this.root
  }

  get boneMap(): ReadonlyMap<string, Bone> {
    return this.bonesByName
  }

  /** Index of the bone named `name`; the first one wins when a name repeats. */
  boneIndex(name: string): number | undefined {
    return this.boneNameIndices.get(name)
  }

  /**
   * Build a skinned line overlay of the quad edges whose bone/cube passes
   * `filter`. The overlay shares the live position and skin buffers, so it
   * follows animation poses and in-place geometry updates without copying
   * vertices. Callers own the returned object and must dispose its geometry
   * (not the shared attributes) when they replace it.
   */
  createEdgeOverlay(
    filter: (boneIndex: number, cubeIndex: number | null) => boolean,
    material: Material
  ): RigidMesh | null {
    const source = this.geometry
    if (this.disposed || !source || !this.rig) return null
    const indices: number[] = []
    const { faces, elements } = this.compiled
    for (let face = 0; face < faces.count; face++) {
      const bone = faces.bone[face]!
      if (this.hiddenBoneIndices.has(bone)) continue
      if (faces.direction[face] !== POLYGON_DIRECTION) {
        if (!filter(bone, elements.cube[faces.element[face]!]!)) continue
        const start = faces.vertexStart[face]!
        indices.push(start, start + 1, start + 1, start + 3, start + 3, start + 2, start + 2, start)
        continue
      }
      if (!filter(bone, null)) continue
      const end = faces.indexStart[face]! + faces.indexCount[face]!
      for (let offset = faces.indexStart[face]!; offset < end; offset += 3) {
        const a = this.compiled.indices[offset]!
        const b = this.compiled.indices[offset + 1]!
        const c = this.compiled.indices[offset + 2]!
        indices.push(a, b, b, c, c, a)
      }
    }
    if (indices.length === 0) return null
    const geometry = new BorrowedAttributesGeometry({
      position: source.getAttribute('position'),
      rigBone: source.getAttribute('rigBone')
    })
    geometry.setIndex(new BufferAttribute(new Uint32Array(indices), 1))
    const overlay = new RigidMesh(geometry, material, this.rig)
    // Three has no skinned line primitive. The renderer picks the draw mode
    // from `isMesh`/`isLineSegments`, so a rigid mesh that reports itself as
    // line segments is drawn as GL_LINES over the shared vertex buffers, and
    // its patched material poses and hides them like the faces.
    Object.assign(overlay, { isMesh: false, isLine: true, isLineSegments: true })
    overlay.raycast = () => {}
    overlay.frustumCulled = false
    overlay.name = '#bedrock-edge-overlay'
    this.root.add(overlay)
    return overlay
  }

  /** World-space bounds of the posed faces whose bone/cube passes `filter`. */
  computeWorldBounds(filter: (boneIndex: number, cubeIndex: number | null) => boolean): Box3 {
    const bounds = new Box3()
    if (this.disposed) return bounds
    this.root.updateMatrixWorld(true)
    const skin = this.bones.map((bone, index) =>
      new Matrix4().multiplyMatrices(
        bone.matrixWorld,
        new Matrix4().fromArray(this.compiled.bones[index]!.inverseBindMatrix)
      )
    )
    const point = new Vector3()
    const include = (vertex: number, boneIndex: number) => {
      const matrix = skin[boneIndex]
      if (!matrix) return
      bounds.expandByPoint(
        point.fromArray(this.compiled.positions, vertex * 3).applyMatrix4(matrix)
      )
    }
    const { faces, elements } = this.compiled
    for (let face = 0; face < faces.count; face++) {
      const bone = faces.bone[face]!
      const polygon = faces.direction[face] === POLYGON_DIRECTION
      if (!filter(bone, polygon ? null : elements.cube[faces.element[face]!]!)) continue
      for (let offset = 0; offset < faces.vertexCount[face]!; offset++)
        include(faces.vertexStart[face]! + offset, bone)
    }
    return bounds
  }

  /** Bone indices of `name` and every descendant, in compiled order. */
  boneSubtreeIndices(name: string): Set<number> {
    const result = new Set<number>()
    const root = this.compiled.bones.find(bone => bone.name === name)
    if (!root) return result
    const children = new Map<number, number[]>()
    for (const bone of this.compiled.bones) {
      if (bone.parentIndex < 0) continue
      const siblings = children.get(bone.parentIndex) ?? []
      siblings.push(bone.index)
      children.set(bone.parentIndex, siblings)
    }
    // Authored bone order is preserved, so a child may precede its parent.
    const pending = [root.index]
    while (pending.length > 0) {
      const index = pending.pop()!
      if (result.has(index)) continue
      result.add(index)
      pending.push(...(children.get(index) ?? []))
    }
    return result
  }

  get renderMeshes(): readonly RigidMesh[] {
    return this.mesh ? [this.mesh] : []
  }

  /** The mesh's draw ranges in order: cutout ranges first, then blend. */
  get drawRanges(): { material: Material; key: string; start: number; count: number }[] {
    return (this.ranges?.ranges ?? []).map(range => ({
      material: range.binding.material,
      key: range.key,
      start: range.start,
      count: range.count
    }))
  }

  /** Show or hide a bone's own faces (not its children's); one texel write. */
  setBoneVisible(name: string, visible: boolean): boolean {
    const index = this.boneNameIndices.get(name)
    if (index === undefined) return false
    this.setBoneVisibleByIndex(index, visible)
    return true
  }

  /** {@link setBoneVisible} for a known index; free when nothing changes. */
  setBoneVisibleByIndex(index: number, visible: boolean) {
    if (visible !== this.hiddenBoneIndices.has(index)) return
    if (visible) this.hiddenBoneIndices.delete(index)
    else this.hiddenBoneIndices.add(index)
    this.rig?.setVisible(index, visible)
  }

  setMaterialResolver(resolver: BedrockMaterialResolver) {
    this.resolver = resolver
    this.rebuild(true)
  }

  /**
   * Re-resolve the faces of `changedElements` (every face when omitted). A
   * face that changes range re-sorts the index buffer; otherwise only the
   * ranges' materials are swapped.
   */
  refreshMaterials(changedElements?: readonly number[]) {
    const ranges = this.ranges
    if (!ranges) return
    let faces: number[] | undefined
    if (changedElements) {
      const { elements } = this.compiled
      faces = []
      for (const element of changedElements) {
        if (element < 0 || element >= elements.count) continue
        const first = elements.firstFace[element]!
        for (let face = first; face < first + elements.faceCount[element]!; face++) faces.push(face)
      }
    }
    const result = ranges.refresh(faces)
    if (result === 'layout') {
      const index = this.geometry?.getIndex()
      if (index) {
        index.clearUpdateRanges()
        index.needsUpdate = true
      }
    }
    if (result !== 'none') this.applyRanges()
  }

  /** Point the mesh's groups and materials at the current draw ranges. */
  private applyRanges() {
    const { mesh, geometry, ranges } = this
    if (!mesh || !geometry || !ranges) return
    geometry.clearGroups()
    const materials: Material[] = []
    for (const [index, range] of ranges.ranges.entries()) {
      geometry.addGroup(range.start, range.count, index)
      materials.push(range.binding.material)
    }
    mesh.material = materials
  }

  /**
   * Replace the authoritative geometry. Same-topology changes keep every
   * mesh, geometry, material, and GPU attribute object alive.
   */
  updateGeometry(
    next: IGeoSchema,
    _changes: readonly GeometryChange[] = [{ kind: 'topology' }]
  ): {
    rebuilt: boolean
    materialElements?: readonly number[]
  } {
    if (this.disposed) return { rebuilt: false }
    if (_changes.length > 0 && _changes.every(change => change.kind === 'cube-uv')) {
      const materialElements = this.updateUvs(next, _changes)
      if (materialElements) return { rebuilt: false, materialElements }
    }
    if (_changes.some(change => change.kind === 'cube-geometry')) {
      const materialElements = this.updateCubes(next, _changes)
      if (materialElements) return { rebuilt: false, materialElements }
    }
    const compiled = compileBedrockGeometry(next)
    this.geometryBounds = undefined
    this.localGeometryEligible = undefined
    const sameTopology = this.sameTopology(compiled)
    if (!sameTopology) {
      const previous = this.compiled.bones
      const hidden = this.hiddenBoneIndices
      if (hidden.size) this.hiddenBoneIndices = new Set()
      this.compiled = compiled
      this.rebuild(true)
      // Indices belong to the old skeleton. Reapply visibility by name.
      for (const index of hidden) {
        const bone = previous[index]
        if (bone) this.setBoneVisible(bone.name, false)
      }
      return { rebuilt: true }
    }

    const materialElements =
      compiled.textureSize[0] === this.compiled.textureSize[0] &&
      compiled.textureSize[1] === this.compiled.textureSize[1]
        ? this.changedCubeElements(_changes)
        : undefined
    this.compiled = compiled
    if (this.mesh?.rayIndex) this.mesh.rayIndex.compiled = compiled
    const sharedGeometry = this.geometry
    if (sharedGeometry) {
      const position = sharedGeometry.getAttribute('position') as BufferAttribute
      const normal = sharedGeometry.getAttribute('normal') as BufferAttribute
      const uvAttribute = sharedGeometry.getAttribute('uv') as BufferAttribute
      position.copyArray(compiled.positions)
      normal.copyArray(compiled.normals)
      uvAttribute.copyArray(normalizedUvs(compiled))
      for (const attribute of [position, normal, uvAttribute]) {
        attribute.clearUpdateRanges()
        attribute.addUpdateRange(0, attribute.array.length)
        attribute.needsUpdate = true
      }
    }
    if (this.geometry) {
      this.geometry.boundingBox = null
      this.geometry.boundingSphere = null
    }
    if (
      _changes.some(
        change =>
          change.kind === 'bone-transform' ||
          change.kind === 'bone-hierarchy' ||
          change.kind === 'topology'
      )
    )
      this.syncSkeleton()
    return { rebuilt: false, materialElements }
  }

  /** Atomically patch dirty cube slices after compiling only their ancestor closure. */
  private updateCubes(next: IGeoSchema, changes: readonly GeometryChange[]): number[] | null {
    // Keep tiny and dense updates on the ordinary full compiler. The local
    // path pays its O(elements) bounds/index admission on the first edit only.
    if (
      this.compiled.elements.count < 32 ||
      changes.length * 4 > this.compiled.elements.count ||
      this.compiled.diagnostics.length
    )
      return null
    const elements = this.changedCubeElements(changes)
    if (!elements) return null
    for (const element of elements) {
      const bone = this.compiled.elements.bone[element]!
      if ((next.bones?.[bone]?.cubes?.length ?? 0) !== this.cubeElementIndices.get(bone)?.size)
        return null
    }
    const result = compileCubePatches(next, this.compiled, elements)
    if (!result) return null
    if (this.localGeometryEligible === undefined) {
      this.localGeometryEligible =
        this.compiled.positions.every(Number.isFinite) &&
        this.compiled.normals.every(Number.isFinite)
    }
    if (!this.localGeometryEligible) return null
    this.geometryBounds ??= new ElementBoundsIndex(this.compiled.elements, this.compiled.faces)
    const geometry = this.geometry
    const position = geometry?.getAttribute('position') as BufferAttribute | undefined
    const normal = geometry?.getAttribute('normal') as BufferAttribute | undefined
    const uv = geometry?.getAttribute('uv') as BufferAttribute | undefined
    const [width, height] = this.compiled.textureSize
    const faces = this.compiled.faces
    const sourceFaces = result.data.faces
    for (const patch of result.patches) {
      for (const { target, source } of patch.faces) {
        const targetStart = faces.vertexStart[target]!
        const sourceStart = sourceFaces.vertexStart[source]!
        const vertexCount = faces.vertexCount[target]!
        const start = targetStart * 3
        const count = vertexCount * 3
        const positions = result.data.positions.subarray(sourceStart * 3, sourceStart * 3 + count)
        const normals = result.data.normals.subarray(sourceStart * 3, sourceStart * 3 + count)
        this.compiled.positions.set(positions, start)
        this.compiled.normals.set(normals, start)
        position?.array.set(positions, start)
        normal?.array.set(normals, start)
        if (position) appendUpdateRange(position, start, count)
        if (normal) appendUpdateRange(normal, start, count)
        const uvStart = targetStart * 2
        for (let offset = 0; offset < vertexCount * 2; offset += 2) {
          const sourceOffset = sourceStart * 2 + offset
          const u = result.data.uvs[sourceOffset]!
          const v = result.data.uvs[sourceOffset + 1]!
          this.compiled.uvs[uvStart + offset] = u
          this.compiled.uvs[uvStart + offset + 1] = v
          if (uv) {
            uv.array[uvStart + offset] = u / width
            uv.array[uvStart + offset + 1] = 1 - v / height
          }
        }
        if (uv) appendUpdateRange(uv, uvStart, vertexCount * 2)
        faces.uvRotation[target] = sourceFaces.uvRotation[source]!
      }
      this.compiled.elements.bounds.set(
        result.data.elements.bounds.subarray(patch.sourceElement * 6, patch.sourceElement * 6 + 6),
        patch.elementIndex * 6
      )
      this.geometryBounds.update(patch.elementIndex)
    }
    this.compiled.bounds = this.geometryBounds.bounds()
    for (const attribute of [position, normal, uv]) {
      if (attribute && attribute.updateRanges.length) attribute.needsUpdate = true
    }
    if (this.geometry) {
      this.geometry.boundingBox = null
      this.geometry.boundingSphere = null
    }
    return elements
  }

  private changedCubeElements(changes: readonly GeometryChange[]): number[] | undefined {
    if (
      !changes.length ||
      changes.some(change => change.kind !== 'cube-uv' && change.kind !== 'cube-geometry')
    )
      return undefined
    this.prepareMaterialLayout()
    const elements = new Set<number>()
    for (const change of changes) {
      if (change.kind !== 'cube-uv' && change.kind !== 'cube-geometry') return undefined
      const boneIndex = this.boneNameIndices.get(change.bone) ?? -1
      const element = this.cubeElementIndices.get(boneIndex)?.get(change.cube)
      if (element === undefined) return undefined
      elements.add(element)
    }
    return [...elements]
  }

  /** Compile only dirty cubes and write their logical UV slices in place. */
  private updateUvs(next: IGeoSchema, changes: readonly GeometryChange[]): number[] | null {
    this.prepareMaterialLayout()
    type FaceUpdate = {
      /** A row of the face table. */
      target: number
      values: Float32Array
      /** Quarter turns. */
      rotation: number
    }
    const updates: FaceUpdate[] = []
    const seen = new Set<string>()
    const elements = new Set<number>()
    for (const change of changes) {
      if (change.kind !== 'cube-uv') return null
      const key = `${change.bone}\0${change.cube}`
      if (seen.has(key)) continue
      seen.add(key)
      const boneIndex = this.boneNameIndices.get(change.bone) ?? -1
      const sourceBone = next.bones?.find(bone => bone.name === change.bone)
      const cube = sourceBone?.cubes?.[change.cube]
      if (boneIndex < 0 || !sourceBone || !cube) return null
      const partial = compileBedrockGeometry({
        description: next.description,
        bones: [{ name: sourceBone.name, mirror: sourceBone.mirror, cubes: [cube] }]
      })
      if (
        partial.textureSize[0] !== this.compiled.textureSize[0] ||
        partial.textureSize[1] !== this.compiled.textureSize[1]
      )
        return null
      const elementIndex = this.cubeElementIndices.get(boneIndex)?.get(change.cube)
      if (elementIndex === undefined) return null
      elements.add(elementIndex)
      const { faces } = this.compiled
      const first = this.compiled.elements.firstFace[elementIndex]!
      const count = this.compiled.elements.faceCount[elementIndex]!
      if (count !== partial.faces.count) return null
      for (let face = 0; face < partial.faces.count; face++) {
        let target = -1
        for (let entry = first; entry < first + count; entry++)
          if (faces.direction[entry] === partial.faces.direction[face]) target = entry
        if (
          target < 0 ||
          this.materialInstance(target) !== partial.materialInstances[partial.faces.material[face]!]
        )
          return null
        const start = partial.faces.vertexStart[face]! * 2
        updates.push({
          target,
          values: partial.uvs.slice(start, start + partial.faces.vertexCount[face]! * 2),
          rotation: partial.faces.uvRotation[face]!
        })
      }
    }

    const geometry = this.geometry
    if (!geometry) return updates.length === 0 ? [...elements] : null
    const uvAttribute = geometry.getAttribute('uv') as BufferAttribute
    const uvArray = uvAttribute.array as Float32Array
    const [width, height] = this.compiled.textureSize
    for (const update of updates) {
      const componentStart = this.compiled.faces.vertexStart[update.target]! * 2
      for (let offset = 0; offset < update.values.length; offset += 2) {
        this.compiled.uvs[componentStart + offset] = update.values[offset]!
        this.compiled.uvs[componentStart + offset + 1] = update.values[offset + 1]!
        uvArray[componentStart + offset] = update.values[offset]! / width
        uvArray[componentStart + offset + 1] = 1 - update.values[offset + 1]! / height
      }
      this.compiled.faces.uvRotation[update.target] = update.rotation
      appendUpdateRange(uvAttribute, componentStart, update.values.length)
    }
    if (updates.length > 0) uvAttribute.needsUpdate = true
    return [...elements]
  }

  pick(intersection: Intersection<Object3D>): BedrockModelHit | null {
    const mesh = intersection.object
    if (!(mesh instanceof RigidMesh) || intersection.faceIndex == null) return null
    if (mesh !== this.mesh) return null
    const face = this.ranges?.triangleFaces[intersection.faceIndex]
    return face === undefined ? null : this.faceHit(face)
  }

  /**
   * Where `ray` (world space) meets `face` in the current pose, as a distance
   * along the ray, or null when it misses. A GPU pick names the face; this
   * places it among other hits.
   */
  faceRayDistance(face: number, ray: Ray): number | null {
    return this.faceIntersection(face, ray)?.distance ?? null
  }

  /**
   * The texture point (logical texels, top-left origin) `ray` meets on
   * `face` in the current pose, or null when it misses: what a brush under
   * the pointer paints.
   */
  faceTexel(face: number, ray: Ray): [number, number] | null {
    const uv = this.faceIntersection(face, ray)?.uv
    return uv ? [uv.x, uv.y] : null
  }

  private faceIntersection(face: number, ray: Ray): { distance: number; uv: Vector2 } | null {
    const { faces, indices, positions, uvs, boneIndices } = this.compiled
    if (!this.rig || face < 0 || face >= faces.count) return null
    this.rig.update()
    const matrix = this.rig.boneMatrix(boneIndices[faces.vertexStart[face]!]!, new Matrix4())
    matrix.premultiply(this.root.matrixWorld)
    const corners = [new Vector3(), new Vector3(), new Vector3()]
    const texels = [new Vector2(), new Vector2(), new Vector2()]
    const point = new Vector3()
    let nearest: { distance: number; uv: Vector2 } | null = null
    const end = faces.indexStart[face]! + faces.indexCount[face]!
    for (let offset = faces.indexStart[face]!; offset < end; offset += 3) {
      for (let corner = 0; corner < 3; corner++) {
        const vertex = indices[offset + corner]!
        corners[corner]!.fromArray(positions, vertex * 3).applyMatrix4(matrix)
        texels[corner]!.fromArray(uvs, vertex * 2)
      }
      if (!ray.intersectTriangle(corners[0]!, corners[1]!, corners[2]!, false, point)) continue
      const distance = point.distanceTo(ray.origin)
      if (nearest && distance >= nearest.distance) continue
      const uv = Triangle.getInterpolation(
        point,
        corners[0]!,
        corners[1]!,
        corners[2]!,
        texels[0]!,
        texels[1]!,
        texels[2]!,
        new Vector2()
      )
      if (uv) nearest = { distance, uv }
    }
    return nearest
  }

  /** The bone, cube and face a face-table row draws. */
  faceHit(face: number): BedrockModelHit {
    const { faces, elements, bones } = this.compiled
    const bone = faces.bone[face]!
    const direction = faces.direction[face]!
    return {
      bone: bones[bone]?.name ?? `bone_${bone}`,
      cube:
        elements.kind[faces.element[face]!] === ELEMENT_CUBE
          ? elements.cube[faces.element[face]!]!
          : null,
      face: direction === POLYGON_DIRECTION ? null : FACE_DIRECTIONS[direction]!,
      materialInstance: this.materialInstance(face)
    }
  }

  private materialInstance(face: number): string | null {
    return this.compiled.materialInstances[this.compiled.faces.material[face]!] ?? null
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.clearRuntime()
    this.root.removeFromParent()
  }

  private sameTopology(next: CompiledBedrockGeometry): boolean {
    const current = this.compiled
    if (
      next.positions.length !== current.positions.length ||
      next.indices.length !== current.indices.length ||
      next.bones.length !== current.bones.length ||
      next.faces.count !== current.faces.count ||
      next.elements.count !== current.elements.count
    )
      return false
    for (let index = 0; index < next.bones.length; index++) {
      const bone = next.bones[index]!
      const previous = current.bones[index]!
      if (
        previous.name !== bone.name ||
        previous.parentIndex !== bone.parentIndex ||
        previous.renderGroupId !== bone.renderGroupId
      )
        return false
    }
    const sameColumns = (left: ArrayLike<number>, right: ArrayLike<number>) => {
      for (let index = 0; index < left.length; index++)
        if (left[index] !== right[index]) return false
      return true
    }
    return (
      sameColumns(next.elements.kind, current.elements.kind) &&
      sameColumns(next.elements.bone, current.elements.bone) &&
      sameColumns(next.elements.cube, current.elements.cube) &&
      sameColumns(next.faces.indexCount, current.faces.indexCount) &&
      sameColumns(next.faces.element, current.faces.element) &&
      sameColumns(next.faces.direction, current.faces.direction) &&
      next.faces.material.every(
        (slot, face) =>
          next.materialInstances[slot] === current.materialInstances[current.faces.material[face]!]
      )
    )
  }

  private setupSkeleton() {
    this.bones = this.compiled.bones.map(entry => {
      const bone = new Bone()
      bone.name = `#pivot.${entry.name}`
      bone.rotation.order = 'ZYX'
      return bone
    })
    const bonesByName = new Map<string, Bone>()
    const boneNameIndices = new Map<string, number>()
    for (const [index, { name }] of this.compiled.bones.entries()) {
      bonesByName.set(name, this.bones[index]!)
      if (!boneNameIndices.has(name)) boneNameIndices.set(name, index)
    }
    this.bonesByName = bonesByName
    this.boneNameIndices = boneNameIndices
    for (const entry of this.compiled.bones) {
      const bone = this.bones[entry.index]!
      const rest = new Matrix4().fromArray(entry.restMatrix)
      if (entry.parentIndex >= 0) {
        const parent = this.bones[entry.parentIndex]!
        const parentInverse = new Matrix4().fromArray(
          this.compiled.bones[entry.parentIndex]!.inverseBindMatrix
        )
        bone.matrix.multiplyMatrices(parentInverse, rest)
        parent.add(bone)
      } else {
        bone.matrix.copy(rest)
        this.root.add(bone)
      }
      bone.matrix.decompose(bone.position, bone.quaternion, bone.scale)
      bone.matrixAutoUpdate = true
    }
    this.root.updateMatrixWorld(true)
    this.rig?.dispose()
    this.rig = new RigTextures(
      this.bones,
      this.compiled.bones.map(entry => entry.inverseBindMatrix),
      this.root
    )
    for (const bone of this.hiddenBoneIndices) this.rig.setVisible(bone, false)
  }

  private syncSkeleton() {
    if (!this.rig || this.bones.length !== this.compiled.bones.length) return
    for (const entry of this.compiled.bones) {
      const bone = this.bones[entry.index]!
      const rest = new Matrix4().fromArray(entry.restMatrix)
      if (entry.parentIndex >= 0) {
        const parentInverse = new Matrix4().fromArray(
          this.compiled.bones[entry.parentIndex]!.inverseBindMatrix
        )
        bone.matrix.multiplyMatrices(parentInverse, rest)
      } else {
        bone.matrix.copy(rest)
      }
      bone.matrix.decompose(bone.position, bone.quaternion, bone.scale)
      bone.updateMatrix()
      this.rig.setInverseBind(entry.index, entry.inverseBindMatrix)
    }
    this.root.updateMatrixWorld(true)
    this.rig.update()
  }

  private rebuild(preserveMesh = false) {
    if (this.disposed) return
    const mesh = preserveMesh ? this.mesh : null
    this.clearRuntime()
    this.setupSkeleton()
    this.buildMesh(mesh)
  }

  /** The element/face layout survives UV edits and material repartitions. */
  private prepareMaterialLayout() {
    if (this.materialLayoutReady) return
    this.cubeElementIndices.clear()
    const { elements } = this.compiled
    for (let index = 0; index < elements.count; index++) {
      if (elements.kind[index] !== ELEMENT_CUBE) continue
      const bone = elements.bone[index]!
      let cubes = this.cubeElementIndices.get(bone)
      if (!cubes) this.cubeElementIndices.set(bone, (cubes = new Map()))
      cubes.set(elements.cube[index]!, index)
    }
    this.materialLayoutReady = true
  }

  /** Build the one geometry and mesh, reusing `mesh` across topology rebuilds. */
  private buildMesh(mesh: RigidMesh | null) {
    const geometry = new BufferGeometry()
    geometry.setAttribute(
      'position',
      new BufferAttribute(new Float32Array(this.compiled.positions), 3)
    )
    geometry.setAttribute('normal', new BufferAttribute(new Float32Array(this.compiled.normals), 3))
    geometry.setAttribute('uv', new BufferAttribute(normalizedUvs(this.compiled), 2))
    geometry.setAttribute(
      'rigBone',
      new BufferAttribute(new Uint16Array(this.compiled.boneIndices), 1)
    )
    geometry.setAttribute('rigFace', new BufferAttribute(vertexFaces(this.compiled), 1))
    // Same-topology edits replace `compiled` without rebuilding the ranges;
    // the resolver must see the current one (its UVs decide translucency).
    const ranges = new MaterialRanges<Material>(
      this.compiled,
      face => this.resolver(this.materialInstance(face), face, this.compiled),
      this.bindByDirection
    )
    geometry.setIndex(new BufferAttribute(ranges.indices, 1))
    this.geometry = geometry
    this.ranges = ranges
    this.mesh = mesh ?? new RigidMesh(geometry, [], this.rig!)
    this.mesh.geometry = geometry
    this.mesh.rig = this.rig!
    this.mesh.rayIndex = buildElementRayIndex(
      this.compiled,
      this.compiled.bones.length,
      ranges.faceTriangleStart
    )
    this.mesh.name = '#bedrock-model'
    if (this.pickable) this.mesh.layers.enable(PICK_LAYER)
    else this.mesh.layers.disable(PICK_LAYER)
    this.applyRanges()
    this.root.add(this.mesh)
  }

  private clearRuntime() {
    this.geometryBounds = undefined
    this.localGeometryEligible = undefined
    this.mesh?.removeFromParent()
    this.geometry?.dispose()
    this.mesh = null
    this.geometry = null
    this.ranges = null
    for (const bone of this.bones) bone.removeFromParent()
    this.rig?.dispose()
    this.bones = []
    this.rig = null
    this.cubeElementIndices.clear()
    this.materialLayoutReady = false
    this.bonesByName = new Map()
    this.boneNameIndices = new Map()
  }
}

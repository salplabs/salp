import { ModelUvs } from './modelUvs'
import { Skeleton } from './skeleton'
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
} from '@salpland/scene'
import type { Intersection } from '@salpland/scene'
import {
  compileBedrockGeometry,
  compileLocators,
  patchAxisBox,
  patchCubeUvs
} from '../core/geometryCompiler'
import { compileCubePatches } from '../core/compileCubePatches'
import { ElementBoundsIndex } from './ElementBoundsIndex'
import { BorrowedAttributesGeometry } from './BorrowedAttributesGeometry'
import { RigPose, RigidMesh } from './rig'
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

// On the first drag these columns can already span millions of lanes.
// TypedArray.every crosses into a callback and boxes every coordinate.
function finiteColumn(data: Float32Array) {
  for (let i = 0; i < data.length; i++) if (!Number.isFinite(data[i])) return false
  return true
}

// Compiler patches update the corresponding box records in lockstep. A
// caller writing a vertex or index directly makes that proof invalid even
// if a material change rebuilds the mesh from the same compiler columns.
class ModelColumn extends BufferAttribute {
  constructor(
    array: BufferAttribute['array'],
    size: number,
    private readonly uv: ModelUvs
  ) {
    super(array, size)
  }
  override set needsUpdate(value: boolean) {
    if (value) this.uv.source.axisBoxes = false
    super.needsUpdate = value
  }
  commit() {
    super.needsUpdate = true
  }
}

function commitColumn(attribute: BufferAttribute) {
  if (attribute instanceof ModelColumn) attribute.commit()
  else attribute.needsUpdate = true
}

/** Retain a sorted disjoint union until Pyrosome consumes the next upload. */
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
 * Scene adapter for the renderer-independent compiler output.
 *
 * One mesh draws every face: its index buffer is ordered into draw ranges by
 * resolved material (cutout first, then blend), one geometry group each, and
 * a material change re-sorts that buffer (see {@link MaterialRanges}). It is skinned
 * rigidly through one {@link RigPose}: one bone per vertex, and hiding a
 * bone writes one texel instead of rebuilding meshes.
 */
export class BedrockModelInstance {
  readonly root: Group
  private compiled: CompiledBedrockGeometry
  private resolver: BedrockMaterialResolver
  private mesh: RigidMesh | null = null
  private pickable = true

  setPickable(pickable: boolean) {
    this.pickable = pickable
  }
  nearestFace(ray: Ray, near = 0, far = Infinity, result?: { distance: number; texel?: Vector2 }) {
    if (!this.pickable || !this.root.visible || !this.mesh?.visible) return null
    return this.mesh.traceFaces(ray, near, far, undefined, result)
  }
  private geometry: BufferGeometry | null = null
  private ranges: MaterialRanges<Material> | null = null
  private bones: Bone[] = []
  private rig: RigPose | null = null
  private hiddenBoneIndices: Uint8Array
  // The compiler emits each bone's cubes in source order before its polygon mesh.
  private cubeRuns?: Uint32Array
  private dirtyMarks?: Uint32Array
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
    this.hiddenBoneIndices = new Uint8Array(this.compiled.bones.length)
    this.root =
      this.compiled.bones.length >= 128 ? new Skeleton(this.compiled.bones.length) : new Group()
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
      if (this.hiddenBoneIndices[bone]) continue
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
    // GuideList draws these shared vertices as lines using the face rig's pose and visibility.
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
    if (visible !== !!this.hiddenBoneIndices[index]) return
    this.hiddenBoneIndices[index] = visible ? 0 : 1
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
      if (this.mesh?.rayIndex) this.mesh.rayIndex.faceTriangleStart = ranges.faceTriangleStart
      const index = this.geometry?.getIndex()
      if (index) {
        index.array = ranges.indices
        index.clearUpdateRanges()
        commitColumn(index)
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
    locatorsOnly?: boolean
  } {
    if (this.disposed) return { rebuilt: false }
    let locatorsOnly = _changes.length > 0
    let uvsOnly = locatorsOnly
    let geometry = false
    for (let i = 0; i < _changes.length; i++) {
      const kind = _changes[i]!.kind
      locatorsOnly &&= kind === 'locator'
      uvsOnly &&= kind === 'cube-uv'
      geometry ||= kind === 'cube-geometry'
    }
    if (
      locatorsOnly &&
      next.bones?.length === this.compiled.bones.length &&
      next.bones.every((bone, i) => bone.name === this.compiled.bones[i]!.name)
    ) {
      this.compiled.locators = compileLocators(next, this.compiled.bones)
      return { rebuilt: false, locatorsOnly: true }
    }
    if (uvsOnly) {
      const materialElements = this.updateUvs(next, _changes)
      if (materialElements) return { rebuilt: false, materialElements }
    }
    if (geometry) {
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
      this.hiddenBoneIndices = new Uint8Array(compiled.bones.length)
      this.compiled = compiled
      this.rebuild(true)
      // Indices belong to the old skeleton. Reapply visibility by name.
      for (let index = 0; index < hidden.length; index++) {
        if (!hidden[index]) continue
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
    if (this.ranges) this.ranges.compiled = compiled
    if (this.mesh?.rayIndex) this.mesh.rayIndex.compiled = compiled
    const sharedGeometry = this.geometry
    if (sharedGeometry) {
      const position = sharedGeometry.getAttribute('position') as BufferAttribute
      const normal = sharedGeometry.getAttribute('normal') as BufferAttribute
      const uvAttribute = sharedGeometry.getAttribute('uv') as ModelUvs
      // Stable attribute identities keep GPU allocations. The compiler owns the only
      // CPU copy, including after a same-topology replacement.
      if (sharedGeometry.index && this.ranges) {
        const index = sharedGeometry.index
        index.array = this.ranges.indices
        if (index.version && index.array === compiled.indices) {
          index.clearUpdateRanges()
          commitColumn(index)
        }
      }
      position.array = compiled.positions
      normal.array = compiled.normals
      const bones = sharedGeometry.getAttribute('rigBone')
      bones.array = compiled.boneIndices
      if (bones.version) commitColumn(bones)
      uvAttribute.update(compiled, 0, compiled.uvs.length)
      for (const attribute of [position, normal, uvAttribute]) {
        attribute.clearUpdateRanges()
        attribute.addUpdateRange(0, attribute.count * attribute.itemSize)
        commitColumn(attribute)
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
    for (let i = 0; i < elements.length; i++) {
      const bone = this.compiled.elements.bone[elements[i]!]!
      if ((next.bones?.[bone]?.cubes?.length ?? 0) !== this.cubeRuns![bone * 2 + 1]) return null
    }
    const geometry = this.geometry
    const position = geometry?.getAttribute('position') as BufferAttribute | undefined
    const normal = geometry?.getAttribute('normal') as BufferAttribute | undefined
    const uv = geometry?.getAttribute('uv') as ModelUvs | undefined
    const faces = this.compiled.faces
    if (patchAxisBox(next, this.compiled, elements)) {
      const current = elements[0]!
      const start = faces.vertexStart[this.compiled.elements.firstFace[current]!]!
      if (position) appendUpdateRange(position, start * 3, 72)
      if (uv) this.patchUvs(uv, current)
      if (this.geometryBounds) this.geometryBounds.update(current)
      else this.geometryBounds = new ElementBoundsIndex(this.compiled.elements)
    } else {
      const result = compileCubePatches(next, this.compiled, elements)
      if (!result) return null
      if (this.localGeometryEligible === undefined) {
        this.localGeometryEligible =
          this.compiled.axisBoxes ||
          (finiteColumn(this.compiled.positions) && finiteColumn(this.compiled.normals))
      }
      if (!this.localGeometryEligible) return null
      this.geometryBounds ??= new ElementBoundsIndex(this.compiled.elements)
      this.compiled.axisBoxes &&= result.data.axisBoxes
      const sourceFaces = result.data.faces
      for (let element = 0; element < result.targets.length; element++) {
        const current = result.targets[element]!
        const layout = this.compiled.elements
        // Every cube emits a contiguous run of quads. Copy the complete
        // run once and queue one dirty span per attribute, even for custom UVs.
        const count = layout.faceCount[current]!
        if (count) {
          const first = layout.firstFace[current]!,
            from = result.data.elements.firstFace[element]!
          const v = faces.vertexStart[first]!,
            src = sourceFaces.vertexStart[from]!
          for (let i = 0; i < count * 12; i++) {
            this.compiled.positions[v * 3 + i] = result.data.positions[src * 3 + i]!
            this.compiled.normals[v * 3 + i] = result.data.normals[src * 3 + i]!
          }
          for (let i = 0; i < count * 8; i++)
            this.compiled.uvs[v * 2 + i] = result.data.uvs[src * 2 + i]!
          for (let i = 0; i < count; i++)
            faces.uvRotation[first + i] = sourceFaces.uvRotation[from + i]!
          if (position) appendUpdateRange(position, v * 3, count * 12)
          if (normal) appendUpdateRange(normal, v * 3, count * 12)
        }
        if (uv) this.patchUvs(uv, current)
        for (let axis = 0; axis < 6; axis++)
          this.compiled.elements.bounds[current * 6 + axis] =
            result.data.elements.bounds[element * 6 + axis]!
        this.geometryBounds.update(current)
      }
    }
    this.geometryBounds.bounds(this.compiled.bounds)
    if (position?.updateRanges.length) commitColumn(position)
    if (normal?.updateRanges.length) commitColumn(normal)
    if (uv?.updateRanges.length) commitColumn(uv)
    if (this.geometry) {
      this.geometry.boundingBox = null
      this.geometry.boundingSphere = null
    }
    return elements
  }

  private changedCubeElements(changes: readonly GeometryChange[]): number[] | undefined {
    if (!changes.length) return undefined
    const first = changes[0]!.kind
    if (first !== 'cube-uv' && first !== 'cube-geometry') return undefined
    this.prepareMaterialLayout()
    const runs = this.cubeRuns!
    // A single drag needs no model-sized duplicate tracking.
    const elements = changes.length > 1 ? new Array<number>(changes.length) : undefined
    for (let i = 0; i < changes.length; i++) {
      const change = changes[i]!
      if (change.kind !== 'cube-uv' && change.kind !== 'cube-geometry') return undefined
      const bone = this.boneNameIndices.get(change.bone)
      if (
        bone === undefined ||
        !Number.isInteger(change.cube) ||
        change.cube < 0 ||
        change.cube >= runs[bone * 2 + 1]!
      )
        return undefined
      const element = runs[bone * 2]! + change.cube
      if (!elements) return [element]
      elements[i] = element
    }
    if (!elements) return undefined
    // Validate before setting any marks. Compact in source order and
    // clear just the words touched by this batch, even on a huge model.
    const marks = (this.dirtyMarks ??= new Uint32Array(
      Math.ceil(this.compiled.elements.count / 32)
    ))
    let used = 0
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i]!
      const word = element >>> 5
      const bit = 1 << (element & 31)
      if (marks[word]! & bit) continue
      marks[word]! |= bit
      elements[used++] = element
    }
    for (let i = 0; i < used; i++) marks[elements[i]! >>> 5] = 0
    elements.length = used
    return elements
  }

  /** Compile only dirty cubes and write their logical UV slices in place. */
  private updateUvs(next: IGeoSchema, changes: readonly GeometryChange[]): number[] | null {
    const elements = this.changedCubeElements(changes)
    if (!elements) return null
    const geometry = this.geometry
    if (!geometry || !patchCubeUvs(next, this.compiled, elements)) return null
    const attribute = geometry.getAttribute('uv') as ModelUvs
    for (const element of elements) this.patchUvs(attribute, element)
    if (attribute.updateRanges.length) attribute.needsUpdate = true
    return elements
  }

  private patchUvs(attribute: ModelUvs, element: number) {
    const { faces, elements } = this.compiled
    const count = elements.faceCount[element]! * 8
    if (!count) return
    const start = faces.vertexStart[elements.firstFace[element]!]! * 2
    attribute.update(this.compiled, start, count)
    appendUpdateRange(attribute, start, count)
  }

  pick(intersection: Intersection<Object3D>): BedrockModelHit | null {
    const mesh = intersection.object
    if (!(mesh instanceof RigidMesh) || intersection.faceIndex == null) return null
    if (mesh !== this.mesh) return null
    const face = this.ranges?.faceOf(intersection.faceIndex)
    return face === undefined ? null : this.faceHit(face)
  }

  /**
   * Where `ray` (world space) meets `face` in the current pose, as a distance
   * along the ray, or null when it misses. A pick names the face; this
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
      const bone =
        this.root instanceof Skeleton && !this.root.ready
          ? this.root.joints[entry.index]!
          : new Bone()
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
    this.rig = new RigPose(
      this.bones,
      this.compiled.bones.map(entry => entry.inverseBindMatrix),
      this.root
    )
    for (let i = 0; i < this.hiddenBoneIndices.length; i++)
      if (this.hiddenBoneIndices[i]) this.rig.setVisible(i, false)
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
    if (this.cubeRuns) return
    const { elements, bones } = this.compiled
    const runs = (this.cubeRuns = new Uint32Array(bones.length * 2))
    for (let i = 0; i < elements.count; i++) {
      if (elements.kind[i] !== ELEMENT_CUBE) continue
      const offset = elements.bone[i]! * 2
      if (!runs[offset + 1]) runs[offset] = i
      runs[offset + 1]!++
    }
  }

  /** Build the one geometry and mesh, reusing `mesh` across topology rebuilds. */
  private buildMesh(mesh: RigidMesh | null) {
    const geometry = new BufferGeometry()
    const uv = new ModelUvs(this.compiled)
    geometry.setAttribute('position', new ModelColumn(this.compiled.positions, 3, uv))
    geometry.setAttribute('normal', new ModelColumn(this.compiled.normals, 3, uv))
    geometry.setAttribute('uv', uv)
    geometry.setAttribute('rigBone', new ModelColumn(this.compiled.boneIndices, 1, uv))
    // Same-topology edits replace `compiled` without rebuilding the ranges;
    // the resolver must see the current one (its UVs decide translucency).
    const ranges = new MaterialRanges<Material>(
      this.compiled,
      face => this.resolver(this.materialInstance(face), face, this.compiled),
      this.bindByDirection
    )
    geometry.setIndex(new ModelColumn(ranges.indices, 1, uv))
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
    if (this.root instanceof Skeleton && this.bones.length) this.root.retire()
    for (const bone of this.bones) bone.removeFromParent()
    this.bones = []
    this.rig = null
    this.cubeRuns = undefined
    this.dirtyMarks = undefined
    this.bonesByName = new Map()
    this.boneNameIndices = new Map()
  }
}

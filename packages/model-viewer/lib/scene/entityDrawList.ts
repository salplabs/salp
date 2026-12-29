import { ModelUvs } from './modelUvs'
import { Skeleton } from './skeleton'
import type { ModelTexture as Texture } from './imageCache'
import { entityTime, type EntityTextureMaterial } from '../entityTextureMaterial'
import { DoubleSide, Matrix4, type Camera, type Object3D } from '@salpland/scene'
import type { EntityDraw, EntityImage, EntityMesh } from '@salpland/pyrosome/entity'
import { RigidMesh } from './rig'

type Draw = EntityDraw & {
  ownParams?: Float32Array<ArrayBuffer>
  material: EntityTextureMaterial
  world: Matrix4
  ownImages?: EntityImage[]
  textures: readonly Texture[]
  images: EntityImage[]
  order: number
  depth: number
}
// Array.sort boxes noninteger comparator results on V8. Preserve stable ties.
const compare = (a: Draw, b: Draw) =>
  Number(a.blend) - Number(b.blend) ||
  a.order - b.order ||
  (a.depth < b.depth ? (a.blend ? 1 : -1) : a.depth > b.depth ? (a.blend ? -1 : 1) : 0)

/** Bounded lifetime of one capture request. Geometry and decoded pixels
 * are borrowed. Poses, visibility and material uniforms can change per view. */
export class EntityDrawList {
  constructor(private readonly editable = false) {}
  private readonly meshes = new WeakMap<
    RigidMesh,
    { mesh: EntityMesh; version: number; boneVersion: number }
  >()
  private readonly vp = new Matrix4()
  private readonly clip = new Matrix4()
  private readonly draws: Draw[] = []
  private count = 0
  waterline?: number
  paintedTexels?: number
  private refreshPose = false
  private ordered = true
  private auxiliary?: (obj: Object3D) => void
  collect(
    root: Object3D,
    camera: Camera | Float32Array,
    refreshPose = false,
    auxiliary?: (obj: Object3D) => void
  ) {
    this.auxiliary = auxiliary
    this.ordered = true
    this.refreshPose = refreshPose
    this.count = 0
    if (camera instanceof Float32Array) this.vp.fromArray(camera)
    else this.vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    this.visit(root)
    this.draws.length = this.count
    if (!this.ordered) this.draws.sort(compare)
    return this.draws
  }
  private readonly visit = (obj: Object3D) => {
    if (!obj.visible) return
    this.auxiliary?.(obj)
    this.mesh(obj)
    const children = obj instanceof Skeleton && !obj.external ? obj.surfaces : obj.children
    for (let i = 0; i < children.length; i++) this.visit(children[i]!)
  }
  private mesh(obj: Object3D) {
    if (!(obj instanceof RigidMesh) || !obj.isMesh) return
    const geometry = obj.geometry,
      index = geometry.index
    if (!index || !index.count) return
    if (this.refreshPose) obj.updatePose()
    const pose = obj.rig.matrices
    const materials = obj.material
    const uv = geometry.getAttribute('uv')
    const position = geometry.getAttribute('position')
    const normal = geometry.getAttribute('normal')
    const bones = geometry.getAttribute('rigBone')
    const boxes =
      uv instanceof ModelUvs &&
      uv.boxes &&
      uv.source.axisBoxes &&
      uv.owns(position) &&
      uv.owns(normal) &&
      uv.owns(bones) &&
      uv.owns(index) &&
      position.array === uv.source.positions &&
      normal.array === uv.source.normals &&
      bones.array === uv.source.boneIndices &&
      index.array === uv.source.indices &&
      geometry.groups.length === 1 &&
      geometry.groups[0]!.start === 0 &&
      geometry.groups[0]!.count === index.count
        ? uv.boxes
        : undefined
    let entry = this.meshes.get(obj)
    if (
      !entry ||
      entry.mesh.boxes !== boxes ||
      entry.boneVersion !== bones.version ||
      (!this.editable && entry.version !== index.version) ||
      (this.editable
        ? entry.mesh.edits![0] !== position ||
          entry.mesh.edits![1] !== normal ||
          entry.mesh.edits![2] !== uv ||
          entry.mesh.edits![3] !== index
        : entry.mesh.indices !== index.array) ||
      entry.mesh.pose !== pose
    ) {
      const mesh: EntityMesh = {
        boxes,
        edits: this.editable ? [position, normal, uv, index] : undefined,
        positions: position.array as Float32Array,
        normals: normal.array as Float32Array,
        uvs: boxes ?? (uv.array as Float32Array),
        bones: bones.array as Uint16Array,
        indices: index.array as Uint32Array,
        pose,
        visibility: obj.rig.visibility
      }
      this.meshes.set(obj, (entry = { mesh, version: index.version, boneVersion: bones.version }))
    }
    // A dense edit can replace the compiler's columns while retaining the
    // attribute objects, the index layout and the GPU allocation.
    if (this.editable) {
      entry.mesh.indices = index.array as Uint32Array
      entry.mesh.positions = position.array as Float32Array
      entry.mesh.normals = normal.array as Float32Array
      entry.mesh.uvs = boxes ?? (uv.array as Float32Array)
      entry.mesh.bones = bones.array as Uint16Array
    }
    entry.mesh.poseStart = obj.rig.poseStart
    entry.mesh.poseEnd = obj.rig.poseEnd
    entry.mesh.stateSlot = obj.rig.stateSlot
    entry.mesh.poseVersion = obj.rig.version
    entry.mesh.stateVersion = obj.rig.stateVersion

    if (Array.isArray(materials)) {
      for (let i = 0; i < geometry.groups.length; i++) {
        const group = geometry.groups[i]!
        const material = materials[group.materialIndex ?? 0]
        if (material?.visible && group.count)
          this.add(obj, entry.mesh, material as EntityTextureMaterial, group.start, group.count)
      }
    } else if (materials.visible)
      this.add(obj, entry.mesh, materials as EntityTextureMaterial, 0, index.count)
  }
  private add(
    obj: RigidMesh,
    mesh: EntityMesh,
    material: EntityTextureMaterial,
    first: number,
    count: number
  ) {
    const blend = material.transparent,
      mirrored = obj.matrixWorld.determinant() < 0
    const both = blend && material.side === DoubleSide && !material.forceSinglePass
    // Blended double-sided geometry draws its back faces first.
    for (let side = both ? 1 : 0; side >= 0; side--) {
      const previous = this.draws[this.count - 1]
      const shared = previous?.material === material
      const draw = (this.draws[this.count++] ??= {
        ownParams: undefined,
        ownImages: undefined,
        material,
        world: obj.matrixWorld,
        mesh,
        params: material.params,
        images: [],
        textures: [],
        first,
        count,
        blend,
        cull: false,
        mirrored,
        order: 0,
        depth: 0
      })
      draw.mesh = mesh
      draw.first = first
      draw.count = count
      draw.blend = blend
      draw.cull = both || material.side !== DoubleSide
      draw.mirrored = side ? !mirrored : mirrored
      draw.order = obj.renderOrder
      draw.material = material
      draw.world = obj.matrixWorld
      if (shared && sameWorld(previous.world, draw.world)) {
        draw.params = previous.params
        draw.depth = previous.depth
      } else {
        this.clip.multiplyMatrices(this.vp, obj.matrixWorld)
        draw.depth = this.clip.elements[14]!
        const p = (draw.params = draw.ownParams ??= new Float32Array(56))
        this.clip.toArray(p, 0)
        obj.matrixWorld.toArray(p, 16)
        p.set(material.params, 32)
        if (this.waterline !== undefined) {
          p[52] = p[52]! | 512
          p[39] = this.waterline
        }
        if (this.paintedTexels !== undefined) {
          p[52] = p[52]! | 256
        }
        p[54] = entityTime
        p[55] = this.paintedTexels ?? 0
      }
      if (previous && compare(previous, draw) > 0) this.ordered = false
      if (shared) {
        draw.images = previous.images
        draw.textures = previous.textures
      } else {
        const images = (draw.images = draw.ownImages ??= [] as EntityImage[])
        if (this.editable) draw.textures = material.textures
        if (images.length !== material.textures.length) images.length = material.textures.length
        for (let i = 0; i < images.length; i++) images[i] = material.textures[i]!.image
      }
    }
  }
}

function sameWorld(a: Matrix4, b: Matrix4) {
  for (let i = 0; i < 16; i++) if (a.elements[i] !== b.elements[i]) return false
  return true
}

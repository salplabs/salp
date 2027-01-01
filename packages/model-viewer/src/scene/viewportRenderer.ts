import { reopen } from './reopen'
import { paintRegion } from './imageCache'
import {
  Color,
  Matrix4,
  type Camera,
  type Scene,
  type Line,
  type Mesh,
  type LineDashedMaterial,
  type Object3D,
  type InstancedMesh,
  type BufferAttribute
} from '@salplabs/scene'
import { ParticleDrawList } from '@salplabs/particle-renderer/core'
import type { ParticleRuntime } from '@salplabs/particle-renderer'
import type { BillboardSurface } from '@salplabs/pyrosome/billboards'
import {
  openEntity,
  type EntityPass,
  type EntityMesh,
  type EntityImage
} from '@salplabs/pyrosome/entity'
import { EntityDrawList } from './entityDrawList'
import { RigidMesh } from './rig'

type Helper = Line | Mesh
const byOrder = (a: Helper, b: Helper) => a.renderOrder - b.renderOrder
const color = new Color()
const pose = new Matrix4()
function prepare(surface: Pick<BillboardSurface, 'primitive'>, object: Helper) {
  const { geometry } = object
  const material = object.material as LineDashedMaterial
  const positions = geometry.getAttribute('position'),
    colors = geometry.getAttribute('color'),
    distances = geometry.getAttribute('lineDistance')
  const instanceColors =
    colors && 'isInstancedBufferAttribute' in colors
      ? (colors as import('@salplabs/scene').InstancedBufferAttribute)
      : undefined
  const vertexColors = instanceColors ? undefined : colors
  const positionData = positions,
    distanceData = distances
  const index = geometry.index
  const line = 'isLine' in object && object.isLine
  const strip = line && !('isLineSegments' in object)
  const n = index?.count ?? positions.count
  const count = strip ? (n - 1) * 2 : n
  const vertices = new Float32Array(count * 5)
  const bytes = new Uint8Array(vertices.buffer)
  const rig = object instanceof RigidMesh ? object.rig : undefined
  const bones = geometry.getAttribute('rigBone')
  let colorVersion = -1,
    distanceVersion = -1,
    indexVersion = -1,
    version = -1,
    skin: number | undefined,
    state: number | undefined,
    r = -1,
    g = -1,
    b = -1,
    opacity = -1
  function update() {
    if (
      version === positionData.version &&
      colorVersion === (vertexColors?.version ?? -1) &&
      distanceVersion === (distanceData?.version ?? -1) &&
      indexVersion === (index?.version ?? -1) &&
      skin === rig?.version &&
      state === rig?.stateVersion &&
      r === material.color.r &&
      g === material.color.g &&
      b === material.color.b &&
      opacity === material.opacity
    )
      return false
    colorVersion = vertexColors?.version ?? -1
    distanceVersion = distanceData?.version ?? -1
    indexVersion = index?.version ?? -1
    version = positionData.version
    skin = rig?.version
    state = rig?.stateVersion
    r = material.color.r
    g = material.color.g
    b = material.color.b
    opacity = material.opacity
    let last = -1,
      visible = true
    const m = pose.elements
    // Without colors of its own, every vertex has the one of the material.
    color.copy(material.color).convertLinearToSRGB()
    for (let i = 0; i < count; i++) {
      const at = strip ? (i + 1) >> 1 : i
      const j = index ? index.getX(at) : at,
        k = i * 5
      const x = positions.getX(j),
        y = positions.getY(j),
        z = positions.getZ(j)
      if (rig) {
        const bone = bones.getX(j)
        if (last !== bone) {
          last = bone
          visible = rig.isVisible(bone)
          rig.boneMatrix(bone, pose)
        }
        vertices[k] = m[0] * x + m[4] * y + m[8] * z + m[12]
        vertices[k + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]
        vertices[k + 2] = m[2] * x + m[6] * y + m[10] * z + m[14]
      } else {
        vertices[k] = x
        vertices[k + 1] = y
        vertices[k + 2] = z
      }
      vertices[k + 3] = distances ? distances.getX(j) / (material.dashSize + material.gapSize) : -1
      if (vertexColors)
        color.fromBufferAttribute(vertexColors, j).multiply(material.color).convertLinearToSRGB()
      bytes[k * 4 + 16] = Math.round(255 * color.r)
      bytes[k * 4 + 17] = Math.round(255 * color.g)
      bytes[k * 4 + 18] = Math.round(255 * color.b)
      bytes[k * 4 + 19] = visible ? Math.round(255 * opacity) : 0
    }
    return true
  }
  update()
  const instanced = 'isInstancedMesh' in object ? (object as InstancedMesh) : undefined
  const matrices = instanced?.instanceMatrix
  const payload =
    instanceColors && matrices
      ? new Float32Array(matrices.array.length)
      : (matrices?.array as Float32Array<ArrayBuffer> | undefined)
  let uploaded = -1,
    painted = -1
  const draw = surface.primitive({
    vertices,
    triangles: !line,
    depth: material.depthTest,
    instances: payload
  })
  const matrix = new Float32Array(16)
  return {
    object,
    bytes: 2 * (vertices.byteLength + (payload?.byteLength ?? 0)),
    frame: 0,
    depth: material.depthTest,
    positions,
    colors,
    index,
    distances,
    geometry,
    material,
    draw,
    render(clip: Matrix4) {
      if (update()) draw.update()
      clip.toArray(matrix)
      if (rig && material.depthTest)
        for (let i = 2; i < 16; i += 4) matrix[i] = matrix[i]! - 0.0002 * matrix[i + 1]!
      const dirty =
        matrices && (uploaded !== matrices.version || painted !== (instanceColors?.version ?? -1))
      if (dirty && instanced && payload) {
        uploaded = matrices.version
        painted = instanceColors?.version ?? -1
        if (instanceColors) {
          // Borrow the unused last row of each affine matrix for instance RGBA.
          for (let i = 0; i < instanced.count; i++) {
            const start = i * 16
            for (let k = 0; k < 16; k++) payload[start + k] = matrices.array[start + k]!
            color.fromBufferAttribute(instanceColors, i).convertLinearToSRGB()
            payload[start + 3] = color.r
            payload[start + 7] = color.g
            payload[start + 11] = color.b
            payload[start + 15] = -1 - (instanceColors.itemSize === 4 ? instanceColors.getW(i) : 1)
          }
        }
      }
      draw.draw(matrix, instanced?.count, geometry.drawRange.count, dirty)
      return line ? 0 : (Math.min(count, geometry.drawRange.count) / 3) * (instanced?.count ?? 1)
    }
  }
}

function particlesOf(runtime: ParticleRuntime | undefined) {
  let count = 0
  if (runtime) for (const effect of runtime.effects) count += effect.billboardBatch?.count ?? 0
  return count
}

// A fallback canvas per antialias mode keeps many simultaneous editors below
// the browser context limit. Each viewer owns its buffers and shader state.
const shared: ({ canvas: HTMLCanvasElement; users: number } | undefined)[] = []
export class ViewportRenderer {
  private readonly models = new EntityDrawList(true)
  private readonly sprites = new ParticleDrawList()
  private readonly secondary = new ParticleDrawList()
  private readonly vp = new Matrix4()
  private readonly guides = new GuideList()
  private readonly matrix = new Float32Array(16)
  private readonly meshes: EntityMesh[] = []
  private readonly images: EntityImage[] = []
  private readonly versions: number[] = []
  // A texture can move to another slot when transparent draws change order.
  // Check identity only on a slot change or paint, never on a steady frame.
  private readonly uploaded = new WeakMap<EntityImage, number>()
  private first?: ParticleRuntime
  private second?: ParticleRuntime
  private disposed = false
  private ratio = 1
  private pass?: EntityPass
  private copy?: CanvasRenderingContext2D
  private source?: HTMLCanvasElement
  readonly ready: Promise<void>
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly options: {
      antialias: boolean
      share: boolean
      lost?: () => void
      restored?: () => void
      /** The view could not come back after its GPU went away. */
      failed?: () => void
    }
  ) {
    this.ready = this.open()
  }
  private restoring?: HTMLCanvasElement
  private readonly restore = () => {
    this.restoring = undefined
    if (this.disposed) return
    void reopen(
      () => this.open(),
      () => this.disposed
    ).then(
      () => {
        if (!this.disposed) this.options.restored?.()
      },
      error => {
        console.error('Could not restore the model viewport', error)
        this.options.failed?.()
      }
    )
  }
  private readonly lost = (event?: Event) => {
    if (this.disposed || !this.pass) return
    if (this.options.lost) {
      this.options.lost()
      return
    }
    // A WebGL canvas keeps its context type for its lifetime. Rebuild only
    // after the browser has restored it. WebGPU can acquire a new device now.
    event?.preventDefault()
    const pass = this.pass
    this.pass = undefined
    this.sprites.dispose()
    this.secondary.dispose()
    this.guides.dispose()
    pass.dispose()
    if (event) {
      this.restoring = this.source ?? this.canvas
      this.restoring.addEventListener('webglcontextrestored', this.restore, { once: true })
    } else this.restore()
  }
  private async open() {
    const pass = await openEntity(
      this.canvas,
      true,
      this.lost,
      this.options.antialias,
      true,
      () => {
        if (this.source) return this.source
        if (this.disposed || !this.options.share) return this.canvas
        const copy = this.canvas.getContext('2d')
        if (!copy) return this.canvas
        this.copy = copy
        const slot = (shared[+this.options.antialias] ??= {
          canvas: document.createElement('canvas'),
          users: 0
        })
        slot.users++
        return (this.source = slot.canvas)
      }
    )
    if (this.disposed) pass.dispose()
    else this.pass = pass
  }
  setPixelRatio(ratio: number) {
    this.ratio = ratio
  }
  setSize(width: number, height: number) {
    const w = Math.max(1, Math.floor(width * this.ratio)),
      h = Math.max(1, Math.floor(height * this.ratio))
    if (this.canvas.width !== w) this.canvas.width = w
    if (this.canvas.height !== h) this.canvas.height = h
    this.canvas.style.width = width + 'px'
    this.canvas.style.height = height + 'px'
  }
  private readonly after = (surface: BillboardSurface) => {
    if (this.first) this.sprites.render(surface, this.first, this.matrix)
    else this.sprites.dispose()
    if (this.second) this.secondary.render(surface, this.second, this.matrix)
    else this.secondary.dispose()
    if (this.guides.calls) surface.begin()
    this.guides.draw(surface, this.vp)
    if (this.guides.calls) surface.end()
  }
  render(scene: Scene, camera: Camera, first?: ParticleRuntime, second?: ParticleRuntime) {
    const pass = this.pass
    if (!pass || this.disposed) return
    if (this.source) {
      if (this.source.width !== this.canvas.width) this.source.width = this.canvas.width
      if (this.source.height !== this.canvas.height) this.source.height = this.canvas.height
    }
    this.first = first
    this.second = second === first ? undefined : second
    camera.updateMatrixWorld()
    this.vp
      .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      .toArray(this.matrix)
    this.guides.begin()
    const draws = this.models.collect(scene, camera, false, this.guides.visit)
    this.guides.end()
    let replaced = false,
      meshCount = 0,
      imageCount = 0
    for (let i = 0; i < draws.length; i++) {
      const draw = draws[i]!
      if (!meshCount || this.meshes[meshCount - 1] !== draw.mesh) {
        if (this.meshes[meshCount] !== draw.mesh) replaced = true
        this.meshes[meshCount++] = draw.mesh
      }
    }
    let previousTextures
    for (let j = 0; j < draws.length; j++) {
      const draw = draws[j]!
      if (previousTextures === draw.textures) continue
      previousTextures = draw.textures
      for (let i = 0; i < draw.images.length; i++) {
        const image = draw.images[i]!
        const version = draw.textures[i]!.version
        if (
          imageCount &&
          this.images[imageCount - 1] === image &&
          this.versions[imageCount - 1] === version
        )
          continue
        const moved = this.images[imageCount] !== image
        if (moved || this.versions[imageCount] !== version) {
          if (moved) {
            replaced = true
            this.images[imageCount] = image
          }
          const last = this.uploaded.get(image)
          if (last !== version) {
            const rect = paintRegion(draw.textures[i]!, last)
            if (last !== undefined) pass.repaint?.(image, rect)
            this.uploaded.set(image, version)
          }
          this.versions[imageCount] = version
        }
        imageCount++
      }
    }
    replaced ||= meshCount !== this.meshes.length || imageCount !== this.images.length
    this.meshes.length = meshCount
    this.images.length = this.versions.length = imageCount
    if (replaced) pass.releaseModels(this.meshes, this.images)
    const sprites = particlesOf(this.first) + particlesOf(this.second)
    pass.draw(draws, undefined, undefined, this.after, sprites)
    for (let i = 0; i < draws.length; i++) {
      const edits = draws[i]!.mesh.edits
      if (edits)
        for (let k = 0; k < edits.length; k++) {
          const stream = edits[k]!
          if (stream.updateRanges.length) (stream as BufferAttribute).clearUpdateRanges()
        }
    }
    if (this.source && this.copy) {
      this.copy.globalCompositeOperation = 'copy'
      this.copy.drawImage(this.source, 0, 0)
    }
  }
  /** Keep the presented frame. Count shared mesh storage and decoded images once per viewport. */
  rest() {
    const pass = this.pass
    let bytes = (pass?.rest() ?? 0) + this.guides.heldBytes()
    const buffers = new Set<ArrayBufferLike>()
    for (const mesh of new Set(this.meshes)) {
      const { positions, normals, uvs, bones, indices, pose, visibility, boxes } = mesh
      for (const data of [positions, normals, uvs, bones, indices, pose, visibility])
        buffers.add(data.buffer)
      if (!pass) continue
      // WebGPU aligns storage to four bytes and stages the visibility mask.
      bytes +=
        pose.byteLength +
        (pass.webgpu ? 8 * Math.ceil(visibility.length / 4) : visibility.byteLength)
      // Box instances use one index buffer for six faces.
      bytes += boxes
        ? boxes.byteLength + 36 * Uint32Array.BYTES_PER_ELEMENT
        : positions.byteLength +
          normals.byteLength +
          uvs.byteLength +
          (pass.webgpu ? 4 * Math.ceil(bones.length / 2) : bones.byteLength) +
          indices.byteLength
    }
    for (const buffer of buffers) bytes += buffer.byteLength
    for (const image of new Set(this.images)) bytes += image.width * image.height * (pass ? 8 : 4)
    const textures = new Set<EntityImage>()
    return (
      bytes +
      this.sprites.heldBytes(this.first, textures) +
      this.secondary.heldBytes(this.second, textures)
    )
  }
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.restoring?.removeEventListener('webglcontextrestored', this.restore)
    this.sprites.dispose()
    this.secondary.dispose()
    this.guides.dispose()
    this.pass?.dispose()
    if (this.source) {
      const key = +this.options.antialias
      if (!--shared[key]!.users) {
        shared[key] = undefined
        this.source.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
      }
    }
  }
}
let frameId = 0

export class GuideList {
  triangles = 0
  heldBytes() {
    let bytes = 0
    for (const entry of this.entries) bytes += entry.bytes
    return bytes
  }
  get calls() {
    return this.count
  }
  private readonly clip = new Matrix4()
  private readonly helpers: Helper[] = []
  private readonly orders: number[] = []
  private readonly sorted: Helper[] = []
  private readonly entries: ReturnType<typeof prepare>[] = []
  // Consult the identity index only on membership or order changes. A steady
  // frame walks the dense array, including during drags and animation.
  private readonly active = new Map<Helper, ReturnType<typeof prepare>>()
  private count = 0
  private changed = false
  readonly visit = (obj: Object3D) => {
    if (obj instanceof RigidMesh) {
      obj.rig.update(this.frame)
      if (obj.isMesh) return
    }
    if (!('isLine' in obj || 'isMesh' in obj)) return
    const helper = obj as Helper
    if (
      Array.isArray(helper.material) ||
      !helper.material.visible ||
      !helper.material.opacity ||
      !('color' in helper.material) ||
      !helper.geometry.getAttribute('position')?.count
    )
      return
    if (this.helpers[this.count] !== helper || this.orders[this.count] !== helper.renderOrder) {
      this.changed = true
      this.orders[this.count] = helper.renderOrder
    }
    this.helpers[this.count++] = helper
  }
  private frame = 0
  collect(scene: Object3D) {
    this.begin()
    scene.traverseVisible(this.visit)
    this.end()
  }
  begin() {
    this.count = 0
    this.changed = false
    this.frame = ++frameId
  }
  end() {
    if (this.count !== this.helpers.length) {
      this.helpers.length = this.count
      this.changed = true
    }
  }
  draw(surface: Pick<BillboardSurface, 'primitive'>, vp: Matrix4) {
    if (this.changed) {
      this.sorted.length = this.count
      for (let i = 0; i < this.count; i++) this.sorted[i] = this.helpers[i]!
      this.sorted.sort(byOrder)
    }
    this.triangles = 0
    for (let i = 0; i < this.count; i++) {
      const obj = this.sorted[i]!
      let entry = this.changed ? this.active.get(obj) : this.entries[i]
      const geometry = obj.geometry
      if (
        !entry ||
        entry.geometry !== geometry ||
        entry.material !== obj.material ||
        entry.depth !== entry.material.depthTest ||
        entry.positions !== geometry.attributes.position ||
        entry.colors !== geometry.attributes.color ||
        entry.index !== geometry.index ||
        entry.distances !== geometry.attributes.lineDistance
      ) {
        entry?.draw.dispose()
        entry = prepare(surface, obj)
        this.active.set(obj, entry)
        this.entries[i] = entry
      }
      if (this.changed) {
        entry.frame = this.frame
        this.entries[i] = entry
      }
      this.triangles += entry.render(this.clip.multiplyMatrices(vp, obj.matrixWorld))
    }

    if (this.changed) {
      this.entries.length = this.count
      if (this.active.size > this.count)
        for (const entry of this.active.values()) {
          if (entry.frame === this.frame) continue
          this.active.delete(entry.object)
          entry.draw.dispose()
        }
    }
  }
  dispose() {
    for (const entry of this.entries) entry.draw.dispose()
    this.active.clear()
    this.entries.length = this.helpers.length = this.sorted.length = this.count = 0
  }
}

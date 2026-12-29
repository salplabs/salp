import { Box3, Vector3, Matrix4, PerspectiveCamera, OrthographicCamera } from 'three'
import { openEntity, type EntityPass } from '@salpland/pyrosome/entity'
import { orbit } from '@salpland/pyrosome/orbit'
import type { ModelViewerCameraState, ModelViewerCameraView, ModelViewerProjection } from '../main'
import type { Model } from '../Model'
import { CAMERA_VIEW_DIRECTIONS } from './directions'
import { EntityDrawList } from './entityDrawList'
import { RigidMesh } from './rig'

/** One compiled model, potentially many animation poses and camera views.
 * Hosts own model disposal. Only changes and running clips request frames. */
export class ModelSurface {
  private readonly perspective = new PerspectiveCamera(70, 1, 0.01, 1000)
  private readonly ortho = new OrthographicCamera(-1, 1, 1, -1, -5000, 5000)
  private readonly list = new EntityDrawList()
  private readonly axes = new Float32Array(16)
  private readonly state = new Float64Array(6)
  private readonly center = new Vector3()
  private readonly target = new Vector3()
  private readonly matrix = new Matrix4()
  private readonly clip = new Float32Array(16)
  private readonly controls: ReturnType<typeof orbit>
  private readonly listeners = new Set<(state: ModelViewerCameraState) => void>()
  private readonly bounds = new Box3()
  private readonly root
  private readonly measure = (obj: import('three').Object3D) => {
    if (obj instanceof RigidMesh) obj.expandByVisible(this.bounds)
  }
  private readonly pose = (obj: import('three').Object3D) => {
    if (obj instanceof RigidMesh) obj.updatePose()
  }
  private pass?: EntityPass
  private projection: ModelViewerProjection = 'perspective'
  private radius = 1
  private frame = 0
  private last = 0
  private disposed = false
  private dirty = true
  private movement = false
  private notify = false
  private grid?: Float32Array
  private readonly halfFov = (70 * Math.PI) / 360

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly model: Model,
    private readonly margin = 1.2
  ) {
    this.root = model.getGroup()
    this.controls = orbit(
      canvas,
      () => {
        this.notify = true
        this.movement = true
        this.invalidate()
      },
      70
    )
  }
  async open(antialias: boolean) {
    this.pass = await openEntity(this.canvas, true, () => this.dispose(), antialias)
    if (this.disposed) {
      this.pass.dispose()
      return
    }
    this.root.updateWorldMatrix(true, true)
    this.root.traverseVisible(this.measure)
    this.bounds.getCenter(this.center)
    this.radius = Math.max(1, this.bounds.getSize(this.target).length() * 0.5)
    this.reset()
  }
  setGround(dark: boolean) {
    const { min, max } = this.bounds
    const footprint = Math.max(max.x, -min.x, max.z, -min.z, 0)
    const grid = (this.grid ??= new Float32Array(4))
    grid[0] = 16
    grid[1] = Math.max(112, footprint * 4)
    grid[2] = footprint * 1.5
    grid[3] = dark ? 1 : 0
    this.invalidate()
  }
  resize(width: number, height: number, ratio: number) {
    const w = Math.max(1, Math.round(width * ratio)),
      h = Math.max(1, Math.round(height * ratio))
    if (this.canvas.width !== w) this.canvas.width = w
    if (this.canvas.height !== h) this.canvas.height = h
    this.perspective.aspect = w / h
    this.movement = true
    this.invalidate()
  }
  get reach() {
    return this.controls.distance
  }
  follow(other: ModelSurface) {
    this.projection = other.projection
    other.controls.snapshot(this.state)
    this.controls.restore(this.state)
    this.notify = false
  }
  addCameraListener(listener: (state: ModelViewerCameraState) => void) {
    this.listeners.add(listener)
    listener(this.cameraState())
    return () => {
      this.listeners.delete(listener)
    }
  }
  private cameraState(): ModelViewerCameraState {
    const q = this.perspective.quaternion
    return { quaternion: [q.x, q.y, q.z, q.w], projection: this.projection }
  }
  setProjection(next: ModelViewerProjection) {
    this.projection = next
    this.notify = this.movement = true
    this.invalidate()
  }
  setCameraView(view: ModelViewerCameraView) {
    this.frameView(view === 'side' ? 'right' : view, 1.3)
  }
  reset() {
    this.frameView('perspective', this.margin)
  }
  private frameView(view: Exclude<ModelViewerCameraView, 'side'>, margin: number) {
    const half = Math.min(this.halfFov, Math.atan(Math.tan(this.halfFov) * this.perspective.aspect))
    const distance =
      (this.radius * margin) / (view === 'perspective' ? Math.sin(half) : Math.tan(half))
    this.controls.frame(
      this.center.x,
      this.center.y,
      this.center.z,
      distance,
      CAMERA_VIEW_DIRECTIONS[view]
    )
    this.setProjection(view === 'perspective' ? 'perspective' : 'orthographic')
    this.updateCamera()
  }
  private updateCamera() {
    const a = this.axes
    this.movement = this.controls.write(a)
    const camera = this.perspective
    camera.position.fromArray(a, 12)
    camera.up.fromArray(a, 4)
    camera.lookAt(this.target.set(a[12]! - a[8]!, a[13]! - a[9]!, a[14]! - a[10]!))
    camera.far = Math.max(1000, this.reach * 12)
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    if (this.projection === 'orthographic') {
      const o = this.ortho
      const half = Math.tan(this.halfFov) * this.reach
      o.top = half
      o.bottom = -half
      o.right = half * camera.aspect
      o.left = -o.right
      o.near = -camera.far
      o.far = camera.far
      o.position.copy(camera.position)
      o.quaternion.copy(camera.quaternion)
      o.updateProjectionMatrix()
      o.updateMatrixWorld()
    }
    if (this.notify && this.listeners.size) {
      const state = this.cameraState()
      for (const listener of this.listeners) listener(state)
    }
    this.notify = this.movement
  }
  invalidate(pose = false) {
    if (pose) this.dirty = true
    if (!this.frame && !this.disposed && this.pass) this.frame = requestAnimationFrame(this.draw)
  }
  private readonly draw = (now: number) => {
    this.frame = 0
    if (this.disposed) return
    if (this.movement) this.updateCamera()
    if (this.model.shouldTick) {
      this.model.tick(this.last ? Math.min(0.1, (now - this.last) / 1000) : 0)
      this.dirty = true
    }
    if (this.dirty) {
      this.root.updateWorldMatrix(true, true)
      this.root.traverseVisible(this.pose)
      this.dirty = false
    }
    const camera = this.projection === 'perspective' ? this.perspective : this.ortho
    if (this.grid)
      this.matrix
        .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
        .toArray(this.clip)
    this.pass!.draw(this.list.collect(this.root, camera), this.grid, this.clip)
    this.last = this.model.shouldTick ? now : 0
    if (this.movement || this.last) this.invalidate()
  }
  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.frame) cancelAnimationFrame(this.frame)
    this.listeners.clear()
    this.controls.dispose()
    this.pass?.dispose()
  }
}

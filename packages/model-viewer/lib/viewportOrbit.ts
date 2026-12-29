import { bindOrbit } from '@salpland/pyrosome/orbit'
import { Vector3, type PerspectiveCamera, type OrthographicCamera } from '@salpland/scene'
type Projection = PerspectiveCamera | OrthographicCamera

/** The camera and target remain authoritative when snapping or restoring a view.
 * Pointer gestures never allocate a temporary vector or dispatch an event object. */
export class ViewportOrbit {
  readonly target = new Vector3()
  private readonly offset = new Vector3()
  private readonly input: ReturnType<typeof bindOrbit>
  private active = true
  enableDamping = false
  private yaw = 0
  private pitch = 0
  constructor(
    public object: Projection,
    canvas: HTMLCanvasElement,
    private readonly change?: () => void,
    readonly start?: () => void
  ) {
    this.input = bindOrbit(canvas, this)
    this.update()
  }
  get enabled() {
    return this.active
  }
  set enabled(value: boolean) {
    this.active = value
    if (!value) {
      this.input.cancel()
      this.yaw = this.pitch = 0
    }
  }
  rotate(yaw: number, pitch: number) {
    this.yaw += yaw
    this.pitch += pitch
    if (!this.enableDamping) this.step()
    this.change?.()
  }
  pan(dx: number, dy: number) {
    const c = this.object
    const scale =
      ('fov' in c
        ? 2 * c.position.distanceTo(this.target) * Math.tan((c.fov * Math.PI) / 360)
        : c.top - c.bottom) / c.zoom
    const delta = this.offset.set(-dx * scale, dy * scale, 0).applyQuaternion(c.quaternion)
    this.target.add(delta)
    c.position.add(delta)
    this.change?.()
  }
  zoom(factor: number) {
    const c = this.object
    if ('fov' in c) {
      const offset = this.offset.copy(c.position).sub(this.target)
      c.position
        .copy(this.target)
        .add(offset.setLength(Math.max(0.001, Math.min(c.far * 0.99, offset.length() * factor))))
    } else {
      c.zoom = Math.max(0.0001, Math.min(1e6, c.zoom / factor))
      c.updateProjectionMatrix()
    }
    this.change?.()
  }
  update() {
    this.yaw = this.pitch = 0
    this.object.lookAt(this.target)
  }
  /** Says whether damping still has movement left for the next frame. */
  step(delta = 1 / 60): boolean {
    const c = this.object
    if (!this.yaw && !this.pitch) return false

    const d = this.offset.copy(c.position).sub(this.target)
    const radius = d.length()
    const step = this.enableDamping ? 1 - Math.pow(0.72, delta * 60) : 1
    const yaw = Math.atan2(d.x, d.z) + step * this.yaw
    const pitch = Math.max(
      -Math.PI / 2 + 0.00001,
      Math.min(Math.PI / 2 - 0.00001, Math.atan2(d.y, Math.hypot(d.x, d.z)) + step * this.pitch)
    )
    const h = radius * Math.cos(pitch)
    c.position.set(
      this.target.x + h * Math.sin(yaw),
      this.target.y + radius * Math.sin(pitch),
      this.target.z + h * Math.cos(yaw)
    )
    c.up.set(0, 1, 0)
    this.yaw *= 1 - step
    this.pitch *= 1 - step
    if (Math.abs(this.yaw) + Math.abs(this.pitch) < 1e-6) this.yaw = this.pitch = 0
    c.lookAt(this.target)
    return this.yaw !== 0 || this.pitch !== 0
  }
  dispose() {
    this.input.dispose()
  }
}

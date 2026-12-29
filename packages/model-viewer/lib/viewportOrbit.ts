import { bindOrbit, Glide } from '@salpland/pyrosome/orbit'
import { Vector3, type PerspectiveCamera, type OrthographicCamera } from '@salpland/scene'
type Projection = PerspectiveCamera | OrthographicCamera

/** The camera and target remain authoritative when snapping or restoring a view.
 * Input asks for a frame, whose `step` moves the camera.
 * Pointer gestures never allocate a temporary vector or dispatch an event object. */
export class ViewportOrbit {
  readonly target = new Vector3()
  private readonly offset = new Vector3()
  private readonly input: ReturnType<typeof bindOrbit>
  private active = true
  private readonly glide = new Glide()
  constructor(
    public object: Projection,
    canvas: HTMLCanvasElement,
    private readonly request: () => void,
    readonly start?: () => void
  ) {
    this.input = bindOrbit(canvas, this)
    this.update(false)
  }
  get enabled() {
    return this.active
  }
  set enabled(value: boolean) {
    this.active = value
    if (!value) {
      this.input.cancel()
      this.glide.stop()
    }
  }
  rotate(yaw: number, pitch: number) {
    this.glide.add(yaw, pitch)
    this.request()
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
    this.request()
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
    this.request()
  }
  /** Snap to the new pose. Hosts that draw and notify synchronously can opt out. */
  update(redraw = true) {
    this.glide.stop()
    this.object.lookAt(this.target)
    if (redraw) this.request()
  }
  /** Glides on and says whether the camera still moves in the next frame. */
  step(seconds: number) {
    const c = this.object,
      glide = this.glide
    if (!glide.yaw && !glide.pitch) return false

    const d = this.offset.copy(c.position).sub(this.target)
    const radius = d.length()
    const share = glide.share(seconds)
    const yaw = Math.atan2(d.x, d.z) + share * glide.yaw
    const pitch = Math.max(
      -Math.PI / 2 + 0.00001,
      Math.min(Math.PI / 2 - 0.00001, Math.atan2(d.y, Math.hypot(d.x, d.z)) + share * glide.pitch)
    )
    const h = radius * Math.cos(pitch)
    c.position.set(
      this.target.x + h * Math.sin(yaw),
      this.target.y + radius * Math.sin(pitch),
      this.target.z + h * Math.cos(yaw)
    )
    c.up.set(0, 1, 0)
    c.lookAt(this.target)
    return glide.spend(share)
  }
  dispose() {
    this.input.dispose()
  }
}

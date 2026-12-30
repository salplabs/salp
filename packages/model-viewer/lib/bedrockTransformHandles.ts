import {
  BufferAttribute,
  BoxGeometry,
  BufferGeometry,
  ConeGeometry,
  DoubleSide,
  Group,
  Line,
  LineBasicMaterial,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Plane,
  Quaternion,
  Raycaster,
  Vector2,
  Vector3,
  type Object3D,
  type PerspectiveCamera,
  type OrthographicCamera
} from '@salpland/scene'
import { AXIS_COLORS, ACTIVE_COLOR, closestLineParameter, handleSize } from './scene/resizeHandles'

type Camera = PerspectiveCamera | OrthographicCamera
type Mode = 'translate' | 'scale' | 'rotate'
type Pointer = { x: number; y: number; button: number }
type EventName = 'mouseDown' | 'mouseUp' | 'change' | 'objectChange'
type Part = Mesh<BufferGeometry, MeshBasicMaterial> | Line<BufferGeometry, LineBasicMaterial>
const axes = ['X', 'Y', 'Z'] as const
const planes = ['YZ', 'XZ', 'XY'] as const
const up = new Vector3(0, 1, 0)
const forward = new Vector3(0, 0, 1)
const snap = (x: number, step: number | null) => (step ? Math.round(x / step) * step : x)

/** For what belongs to no axis. Readable on light and dark backgrounds. */
const NEUTRAL_COLOR = 0x94a3b8

// Handles live in world space with a single camera-dependent scale. Picking
// transforms one ray into that unit space and never traverses model meshes.
export class BedrockTransformHandles {
  private readonly root = new Group()
  private readonly parts: Part[] = []
  private readonly callbacks: Partial<Record<EventName, () => void>> = {}
  private readonly caster = new Raycaster()
  private readonly pointer = new Vector2()
  private readonly inverse = new Matrix4()
  private readonly parentInverse = new Matrix4()
  private readonly basis = new Quaternion()
  private readonly inverseBasis = new Quaternion()
  private readonly startRotation = new Quaternion()
  private readonly parentRotation = new Quaternion()
  private readonly rotation = new Quaternion()
  private readonly startScale = new Vector3()
  private readonly origin = new Vector3()
  private readonly start = new Vector3()
  private readonly direction = new Vector3()
  private readonly delta = new Vector3()
  private readonly dragEye = new Vector3()
  private readonly eye = new Vector3()
  private readonly a = new Vector3()
  private readonly b = new Vector3()
  private readonly hit = new Vector3()
  private readonly plane = new Plane()
  private readonly eventPoint = { x: 0, y: 0, button: 0 }
  private mode: Mode = 'translate'
  private space: 'local' | 'world' = 'world'
  private built?: Mode
  private translationSnap: number | null = null
  private rotationSnap: number | null = null
  private scaleSnap: number | null = null
  private pointerId = -1
  private along = 0
  private lastAngle = 0
  private angle = 0
  private edgeOn = false
  axis: string | null = null
  object?: Object3D
  enabled = true
  dragging = false
  constructor(
    public camera: Camera,
    private readonly canvas?: HTMLCanvasElement
  ) {
    this.root.visible = false
    canvas?.addEventListener('pointerdown', this.down)
    canvas?.addEventListener('pointermove', this.move)
    canvas?.addEventListener('pointerup', this.up)
    canvas?.addEventListener('pointercancel', this.up)
    canvas?.addEventListener('lostpointercapture', this.up)
    canvas?.addEventListener('pointerleave', this.leave)
  }
  addEventListener(name: EventName, callback: () => void) {
    this.callbacks[name] = callback
  }
  getHelper() {
    return this.root
  }
  setMode(mode: Mode) {
    this.mode = mode
    if (this.object) this.sync()
  }
  setSpace(space: 'local' | 'world') {
    this.space = space
  }
  setTranslationSnap(step: number | null) {
    this.translationSnap = step
  }
  setRotationSnap(step: number | null) {
    this.rotationSnap = step
  }
  setScaleSnap(step: number | null) {
    this.scaleSnap = step
  }
  attach(target: Object3D) {
    this.object = target
    this.root.visible = true
    this.sync()
  }
  detach() {
    this.root.visible = false
    this.object = undefined
    this.pointerId = -1
    this.dragging = false
    this.highlight(null)
  }
  private clear() {
    for (const part of this.parts) {
      part.geometry.dispose()
      part.material.dispose()
    }
    this.parts.length = 0
    this.root.clear()
  }
  private add(name: string, geometry: BufferGeometry, color: number, opacity = 1, ring = false) {
    const style = {
      color,
      opacity,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: DoubleSide
    }
    const part = ring
      ? new Line(geometry, new LineBasicMaterial(style))
      : new Mesh(geometry, new MeshBasicMaterial(style))
    part.name = name
    part.userData.tint = color
    part.renderOrder = 10000
    this.parts.push(part)
    this.root.add(part)
    return part
  }
  private build() {
    this.clear()
    this.built = this.mode
    if (this.mode === 'rotate') {
      for (let i = 0; i < 4; i++) {
        const points = new Float32Array(65 * 3)
        const r = i === 3 ? 0.67 : 0.5
        for (let j = 0; j <= 64; j++) {
          const angle = (Math.PI * j) / 32
          const v = this.a
            .setScalar(0)
            .setComponent((i + 1) % 3, r * Math.cos(angle))
            .setComponent((i + 2) % 3, r * Math.sin(angle))
          if (i === 3) v.set(r * Math.cos(angle), r * Math.sin(angle), 0)
          v.toArray(points, j * 3)
        }
        this.add(
          axes[i] ?? 'E',
          new BufferGeometry().setAttribute('position', new BufferAttribute(points, 3)),
          AXIS_COLORS[i] ?? NEUTRAL_COLOR,
          1,
          true
        )
      }
      return
    }
    for (let i = 0; i < 3; i++) {
      const sign = i === 0 ? -1 : 1
      const axis = axes[i]!,
        color = AXIS_COLORS[i]!
      const q = this.rotation.setFromUnitVectors(up, this.a.setScalar(0).setComponent(i, sign))
      this.add(
        axis,
        new BoxGeometry(0.014, 0.46, 0.014).translate(0, 0.23, 0).applyQuaternion(q),
        color
      )
      const tip =
        this.mode === 'translate'
          ? new ConeGeometry(0.045, 0.13, 10)
          : new BoxGeometry(0.085, 0.085, 0.085)
      this.add(axis, tip.translate(0, 0.5, 0).applyQuaternion(q), color)
      const size = this.a.setScalar(0.14).setComponent(i, 0.006)
      const center = this.b.set(-0.19, 0.19, 0.19).setComponent(i, 0)
      this.add(
        planes[i]!,
        new BoxGeometry(size.x, size.y, size.z).translate(center.x, center.y, center.z),
        color,
        0.44
      )
    }
    this.add('XYZ', new BoxGeometry(0.09, 0.09, 0.09), NEUTRAL_COLOR, 0.9)
  }
  sync() {
    const obj = this.object
    if (!obj) return
    if (this.mode !== this.built) this.build()
    obj.getWorldPosition(this.root.position)
    if (this.space === 'local' || this.mode === 'scale')
      obj.getWorldQuaternion(this.root.quaternion)
    else this.root.quaternion.identity()
    const c = this.camera
    c.updateMatrixWorld()
    this.root.scale.setScalar(handleSize(c, this.root.position))
    if ('fov' in c) this.eye.subVectors(c.position, this.root.position).normalize()
    else c.getWorldDirection(this.eye).negate()
    this.eye.applyQuaternion(this.rotation.copy(this.root.quaternion).invert())
    if (this.mode === 'rotate') this.parts[3]!.quaternion.setFromUnitVectors(forward, this.eye)
    else
      for (let i = 0; i < 3; i++) {
        const dot = Math.abs(this.eye.getComponent(i))
        this.parts[i * 3]!.visible = this.parts[i * 3 + 1]!.visible = dot < 0.99
        this.parts[i * 3 + 2]!.visible = dot > 0.15
      }
    this.root.updateMatrixWorld(true)
  }
  private ray(p: Pointer) {
    this.caster.setFromCamera(this.pointer.set(p.x, p.y), this.camera)
    return this.caster.ray
  }
  private highlight(name: string | null) {
    if (this.axis === name) return
    this.axis = name
    for (const part of this.parts)
      part.material.color.setHex(part.name === name ? ACTIVE_COLOR : part.userData.tint)
    this.callbacks.change?.()
  }
  pointerHover(p: Pointer) {
    if (!this.object || !this.enabled || this.dragging) return
    const ray = this.ray(p).applyMatrix4(this.inverse.copy(this.root.matrixWorld).invert())
    let best = Infinity,
      axis: string | null = null
    if (this.mode === 'rotate') {
      for (const part of this.parts) {
        const points = part.geometry.attributes.position!
        this.a.fromBufferAttribute(points, 0).applyQuaternion(part.quaternion)
        for (let j = 1; j < points.count; j++) {
          this.b.fromBufferAttribute(points, j).applyQuaternion(part.quaternion)
          const d = ray.distanceSqToSegment(this.a, this.b, this.hit)
          if (d < 0.003 && d < best) {
            best = d
            axis = part.name
          }
          this.a.copy(this.b)
        }
      }
      if (!axis && ray.distanceSqToPoint(this.a.setScalar(0)) < 0.45 ** 2) axis = 'XYZE'
    } else {
      const center = this.a.setScalar(0)
      if (ray.distanceSqToPoint(center) < 0.065 ** 2) axis = 'XYZ'
      else
        for (let i = 0; i < 3; i++) {
          if (this.parts[i * 3]!.visible) {
            this.b.setScalar(0).setComponent(i, i === 0 ? -0.56 : 0.56)
            const d = ray.distanceSqToSegment(center, this.b, this.hit)
            if (d < 0.067 ** 2 && d < best) {
              best = d
              axis = axes[i]!
            }
          }
          if (!this.parts[i * 3 + 2]!.visible) continue
          this.plane.set(this.b.setScalar(0).setComponent(i, 1), 0)
          if (ray.intersectPlane(this.plane, this.hit)) {
            this.hit.x *= -1
            const u = this.hit.getComponent((i + 1) % 3),
              v = this.hit.getComponent((i + 2) % 3)
            if (u >= 0.12 && u <= 0.26 && v >= 0.12 && v <= 0.26) {
              axis = planes[i]!
              break
            }
          }
        }
    }
    this.highlight(axis)
  }
  pointerDown(p: Pointer) {
    if (p.button !== 0 || this.dragging || !this.object || !this.enabled) return
    this.pointerHover(p)
    const axis = this.axis,
      obj = this.object
    if (!axis) return
    const ray = this.ray(p)
    this.origin.copy(this.root.position)
    this.basis.copy(this.root.quaternion)
    this.inverseBasis.copy(this.basis).invert()
    this.startRotation.copy(obj.quaternion)
    this.startScale.copy(obj.scale)
    if (obj.parent) {
      this.parentInverse.copy(obj.parent.matrixWorld).invert()
      obj.parent.getWorldQuaternion(this.parentRotation)
    } else {
      this.parentRotation.identity()
      this.parentInverse.identity()
    }
    const index = 'XYZ'.indexOf(axis)
    this.camera.getWorldDirection(this.dragEye).negate()
    if (axis.length === 1 && index >= 0)
      this.direction.setScalar(0).setComponent(index, 1).applyQuaternion(this.basis)
    else if (axis.length === 2)
      this.direction
        .setScalar(0)
        .setComponent(planes.indexOf(axis as (typeof planes)[number]), 1)
        .applyQuaternion(this.basis)
    else this.direction.copy(this.dragEye)
    this.edgeOn = this.mode === 'rotate' && Math.abs(this.direction.dot(ray.direction)) < 0.12
    this.plane.setFromNormalAndCoplanarPoint(
      this.edgeOn ? this.dragEye : this.direction,
      this.origin
    )
    if (this.mode !== 'rotate' && axis.length === 1) {
      this.along = closestLineParameter(ray, this.origin, this.direction)
    } else {
      if (!ray.intersectPlane(this.plane, this.start)) return
      this.start.sub(this.origin)
    }
    this.angle = this.lastAngle = 0
    this.dragging = true
    this.callbacks.mouseDown?.()
  }
  pointerMove(p: Pointer) {
    const obj = this.object,
      axis = this.axis
    if (!this.dragging || !obj || !axis || !this.enabled) return
    const ray = this.ray(p)
    const single = axis.length === 1 && this.mode !== 'rotate'
    const delta = this.delta
    if (single)
      delta
        .copy(this.direction)
        .multiplyScalar(closestLineParameter(ray, this.origin, this.direction) - this.along)
    else {
      if (!ray.intersectPlane(this.plane, delta)) return
      delta.sub(this.origin)
    }
    if (this.mode === 'rotate') {
      const direction = this.a.copy(this.direction)
      if (axis === 'XYZE' || this.edgeOn) {
        delta.sub(this.start)
        const tangent = this.b.crossVectors(this.dragEye, delta)
        if (axis === 'XYZE') direction.copy(tangent).normalize()
        this.angle = (tangent.dot(direction) * 2) / this.root.scale.x
      } else {
        const angle = Math.atan2(
          this.b.crossVectors(this.start, delta).dot(direction),
          this.start.dot(delta)
        )
        const change = angle - this.lastAngle
        this.angle +=
          change > Math.PI
            ? change - 2 * Math.PI
            : change < -Math.PI
              ? change + 2 * Math.PI
              : change
        this.lastAngle = angle
      }
      direction.applyQuaternion(this.rotation.copy(this.parentRotation).invert())
      obj.quaternion
        .copy(this.startRotation)
        .premultiply(this.rotation.setFromAxisAngle(direction, snap(this.angle, this.rotationSnap)))
        .normalize()
    } else if (this.mode === 'translate') {
      if (!single) delta.sub(this.start)
      delta.applyQuaternion(this.inverseBasis)
      for (let i = 0; i < 3; i++)
        delta.setComponent(
          i,
          axis.includes(axes[i]!) ? snap(delta.getComponent(i), this.translationSnap) : 0
        )
      obj.position.copy(
        delta.applyQuaternion(this.basis).add(this.origin).applyMatrix4(this.parentInverse)
      )
    } else {
      if (single) {
        const ratio = 1 + delta.dot(this.direction) / this.along
        delta.setScalar(ratio)
      } else if (axis === 'XYZ') {
        delta.sub(this.start).applyQuaternion(this.rotation.copy(this.camera.quaternion).invert())
        delta.setScalar(1 + (delta.x + delta.y) / this.root.scale.x)
      } else
        delta
          .applyQuaternion(this.inverseBasis)
          .divide(this.b.copy(this.start).applyQuaternion(this.inverseBasis))
      for (let i = 0; i < 3; i++)
        if (axis.includes(axes[i]!)) {
          const value = snap(
            this.startScale.getComponent(i) * delta.getComponent(i),
            this.scaleSnap
          )
          if (Number.isFinite(value)) obj.scale.setComponent(i, value || this.scaleSnap || 0.0001)
        }
    }
    this.callbacks.objectChange?.()
    this.callbacks.change?.()
  }
  pointerUp(_p: Pointer) {
    if (!this.dragging) return
    this.dragging = false
    this.pointerId = -1
    this.callbacks.mouseUp?.()
    this.highlight(null)
  }
  private point(e: PointerEvent) {
    const rect = this.canvas!.getBoundingClientRect()
    const p = this.eventPoint
    p.x = (2 * (e.clientX - rect.left)) / rect.width - 1
    p.y = 1 - (2 * (e.clientY - rect.top)) / rect.height
    p.button = e.button
    return p
  }
  private readonly down = (e: PointerEvent) => {
    if (!this.enabled || !this.object || this.dragging) return
    this.pointerDown(this.point(e))
    if (this.dragging) {
      this.pointerId = e.pointerId
      this.canvas!.setPointerCapture(e.pointerId)
    }
  }
  private readonly move = (e: PointerEvent) => {
    if (!this.enabled || !this.object) return
    if (this.dragging) {
      if (e.pointerId === this.pointerId) this.pointerMove(this.point(e))
    } else if (!e.buttons) this.pointerHover(this.point(e))
  }
  private readonly leave = () => {
    if (!this.dragging) this.highlight(null)
  }
  private readonly up = (e: PointerEvent) => {
    if (this.pointerId === e.pointerId) this.pointerUp(this.eventPoint)
  }
  dispose() {
    this.clear()
    this.root.removeFromParent()
    const c = this.canvas
    c?.removeEventListener('pointerdown', this.down)
    c?.removeEventListener('pointermove', this.move)
    c?.removeEventListener('pointerup', this.up)
    c?.removeEventListener('pointercancel', this.up)
    c?.removeEventListener('lostpointercapture', this.up)
    c?.removeEventListener('pointerleave', this.leave)
  }
}

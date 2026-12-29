import { Vector3, Vector2, Matrix4 } from './transform'
import { Camera, Object3D, OrthographicCamera } from './nodes'
import type { Mesh } from './geometry'
const p = new Vector3(),
  u = new Vector3(),
  v = new Vector3(),
  w = new Vector3(),
  h = new Vector3(),
  k = new Vector3()
export class Sphere {
  constructor(
    public center = new Vector3(),
    public radius = -1
  ) {}
}
export class Plane {
  constructor(
    public normal = new Vector3(1, 0, 0),
    public constant = 0
  ) {}
  set(normal: Vector3, constant: number) {
    this.normal.copy(normal)
    this.constant = constant
    return this
  }
  setFromNormalAndCoplanarPoint(n: Vector3, q: Vector3) {
    return this.set(n, -n.dot(q))
  }
}
export class Box3 {
  constructor(
    public min = new Vector3(Infinity, Infinity, Infinity),
    public max = new Vector3(-Infinity, -Infinity, -Infinity)
  ) {}
  set(a: Vector3, b: Vector3) {
    this.min.copy(a)
    this.max.copy(b)
    return this
  }
  makeEmpty() {
    this.min.setScalar(Infinity)
    this.max.setScalar(-Infinity)
    return this
  }
  isEmpty() {
    const { min: a, max: b } = this
    return a.x > b.x || a.y > b.y || a.z > b.z
  }
  setFromCenterAndSize(center: Vector3, size: Vector3) {
    this.min.copy(center).addScaledVector(size, -0.5)
    this.max.copy(center).addScaledVector(size, 0.5)
    return this
  }
  expandByPoint(q: Vector3) {
    const { min: a, max: b } = this
    a.x = Math.min(a.x, q.x)
    a.y = Math.min(a.y, q.y)
    a.z = Math.min(a.z, q.z)
    b.x = Math.max(b.x, q.x)
    b.y = Math.max(b.y, q.y)
    b.z = Math.max(b.z, q.z)
    return this
  }
  union(b: Box3) {
    if (!b.isEmpty()) this.expandByPoint(b.min).expandByPoint(b.max)
    return this
  }
  getCenter(q: Vector3) {
    return this.isEmpty() ? q.setScalar(0) : q.addVectors(this.min, this.max).multiplyScalar(0.5)
  }
  getSize(q: Vector3) {
    return this.isEmpty() ? q.setScalar(0) : q.subVectors(this.max, this.min)
  }
  getBoundingSphere(s: Sphere) {
    this.getCenter(s.center)
    s.radius = this.isEmpty() ? -1 : this.max.distanceTo(s.center)
    return s
  }
  setFromObject(node: Object3D, precise = false) {
    return this.makeEmpty().expandByObject(node, precise)
  }
  expandByObject(node: Object3D, precise = false) {
    node.updateWorldMatrix(false, false)
    const mesh = node as Mesh,
      geo = mesh.geometry
    if (geo?.attributes.position) {
      if (precise) {
        for (let i = 0; i < geo.attributes.position.count; i++)
          this.expandByPoint(mesh.getVertexPosition(i, p).applyMatrix4(mesh.matrixWorld))
      } else {
        if (!geo.boundingBox) geo.computeBoundingBox()
        const { min: a, max: b } = geo.boundingBox!
        if (!geo.boundingBox!.isEmpty())
          for (let i = 0; i < 8; i++)
            this.expandByPoint(
              p
                .set(i & 1 ? a.x : b.x, i & 2 ? a.y : b.y, i & 4 ? a.z : b.z)
                .applyMatrix4(mesh.matrixWorld)
            )
      }
    }
    for (const child of node.children) this.expandByObject(child, precise)
    return this
  }
}
export class Frustum {
  private readonly planes = new Float64Array(24)
  setFromProjectionMatrix(m: Matrix4) {
    const a = m.elements
    for (let i = 0; i < 6; i++)
      for (let j = 0; j < 4; j++)
        this.planes[i * 4 + j] = a[4 * j + 3]! + (i & 1 ? -1 : 1) * a[4 * j + (i >> 1)]!
    return this
  }
  intersectsBox({ min, max }: Box3) {
    const a = this.planes
    for (let i = 0; i < 24; i += 4) {
      const x = a[i]!,
        y = a[i + 1]!,
        z = a[i + 2]!
      if (
        x * (x < 0 ? min : max).x +
          y * (y < 0 ? min : max).y +
          z * (z < 0 ? min : max).z +
          a[i + 3]! <
        0
      )
        return false
    }
    return true
  }
}
export const Triangle = {
  getNormal(a: Vector3, b: Vector3, c: Vector3, out: Vector3) {
    return out.crossVectors(u.subVectors(b, a), v.subVectors(c, a)).normalize()
  },
  getInterpolation(
    point: Vector3,
    a: Vector3,
    b: Vector3,
    c: Vector3,
    ta: Vector2,
    tb: Vector2,
    tc: Vector2,
    out: Vector2
  ) {
    u.subVectors(b, a)
    v.subVectors(c, a)
    w.subVectors(point, a)
    const aa = u.dot(u),
      bb = v.dot(v),
      ab = u.dot(v),
      ca = w.dot(u),
      cb = w.dot(v),
      det = aa * bb - ab * ab
    if (!det) return null
    const s = (bb * ca - ab * cb) / det,
      t = (aa * cb - ab * ca) / det
    return out.set(
      ta.x * (1 - s - t) + tb.x * s + tc.x * t,
      ta.y * (1 - s - t) + tb.y * s + tc.y * t
    )
  }
}
export class Ray {
  constructor(
    public origin = new Vector3(),
    public direction = new Vector3(0, 0, -1)
  ) {}
  copy(ray: Ray) {
    this.origin.copy(ray.origin)
    this.direction.copy(ray.direction)
    return this
  }
  applyMatrix4(m: Matrix4) {
    this.origin.applyMatrix4(m)
    this.direction.transformDirection(m)
    return this
  }
  at(d: number, out: Vector3) {
    return out.copy(this.origin).addScaledVector(this.direction, d)
  }
  distanceSqToSegment(a: Vector3, b: Vector3, out: Vector3) {
    u.subVectors(b, a)
    v.subVectors(this.origin, a)
    const length = u.lengthSq(),
      along = this.direction.dot(u),
      offset = v.dot(this.direction),
      projected = v.dot(u),
      den = length - along * along
    let s = den > 0 ? Math.max(0, Math.min(1, (projected - offset * along) / den)) : 0
    if (s * along < offset || den <= 0) s = Math.max(0, Math.min(1, projected / (length || 1)))
    this.at(Math.max(0, s * along - offset), out)
    return w.copy(a).addScaledVector(u, s).distanceToSquared(out)
  }
  distanceSqToPoint(q: Vector3) {
    w.subVectors(q, this.origin)
    const d = Math.max(0, w.dot(this.direction))
    return w.addScaledVector(this.direction, -d).lengthSq()
  }
  intersectPlane(plane: Plane, out: Vector3) {
    const den = plane.normal.dot(this.direction),
      num = -plane.constant - plane.normal.dot(this.origin)
    if (!den) return num === 0 ? out.copy(this.origin) : null
    return num / den >= 0 ? this.at(num / den, out) : null
  }
  intersectSphere(s: Sphere, out: Vector3) {
    w.subVectors(s.center, this.origin)
    const t = w.dot(this.direction),
      d = s.radius * s.radius - w.lengthSq() + t * t
    if (d < 0) return null
    const offset = Math.sqrt(d)
    return t + offset < 0 ? null : this.at(t - offset >= 0 ? t - offset : t + offset, out)
  }
  intersectTriangle(a: Vector3, b: Vector3, c: Vector3, cull: boolean, out: Vector3) {
    u.subVectors(b, a)
    v.subVectors(c, a)
    h.crossVectors(this.direction, v)
    const det = u.dot(h)
    if (det === 0 || (cull && det < 0)) return null
    w.subVectors(this.origin, a)
    const s = w.dot(h) / det
    if (s < 0 || s > 1) return null
    k.crossVectors(w, u)
    const t = this.direction.dot(k) / det
    if (t < 0 || s + t > 1) return null
    const d = v.dot(k) / det
    return d < 0 ? null : this.at(d, out)
  }
}
export type Intersection<T extends Object3D = Object3D> = {
  distance: number
  point: Vector3
  object: T
  faceIndex?: number
  face?: { a: number; b: number; c: number; normal: Vector3; materialIndex: number }
  uv?: Vector2
}
function compare(a: Intersection, b: Intersection) {
  return a.distance - b.distance
}
export class Raycaster {
  readonly ray: Ray
  constructor(
    origin?: Vector3,
    direction?: Vector3,
    public near = 0,
    public far = Infinity
  ) {
    this.ray = new Ray(origin, direction)
  }
  setFromCamera({ x, y }: { x: number; y: number }, camera: Camera) {
    const { origin, direction } = this.ray
    if (camera instanceof OrthographicCamera) {
      origin.set(x, y, (camera.near + camera.far) / (camera.near - camera.far)).unproject(camera)
      direction.set(0, 0, -1).transformDirection(camera.matrixWorld)
    } else {
      origin.setFromMatrixPosition(camera.matrixWorld)
      direction.set(x, y, 0.5).unproject(camera).sub(origin).normalize()
    }
  }
  private visit(node: Object3D, recursive: boolean, out: Intersection[]) {
    node.raycast(this, out)
    if (recursive) for (const child of node.children) this.visit(child, true, out)
  }
  intersectObject(node: Object3D, recursive = true, out: Intersection[] = []) {
    this.visit(node, recursive, out)
    return out.sort(compare)
  }
  intersectObjects(nodes: readonly Object3D[], recursive = true, out: Intersection[] = []) {
    for (const node of nodes) this.visit(node, recursive, out)
    return out.sort(compare)
  }
}

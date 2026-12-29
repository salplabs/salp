import { Euler, Quaternion, Vector3, Matrix4 } from './transform'
import type { Intersection, Raycaster } from './query'
const x = new Vector3(),
  y = new Vector3(),
  z = new Vector3(),
  eye = new Vector3(),
  goal = new Vector3(),
  basis = new Matrix4(),
  parentRotation = new Quaternion()

export class Object3D {
  name = ''
  parent: Object3D | null = null
  readonly children: Object3D[] = []
  readonly position = new Vector3()
  readonly scale = new Vector3(1, 1, 1)
  readonly rotation = new Euler()
  readonly quaternion = new Quaternion()
  readonly matrix = new Matrix4()
  readonly matrixWorld = new Matrix4()
  matrixAutoUpdate = true
  matrixWorldAutoUpdate = true
  matrixWorldNeedsUpdate = false
  visible = true
  renderOrder = 0
  frustumCulled = true
  userData: Record<string, any> = {}
  constructor() {
    this.rotation.linked = this.quaternion
    this.quaternion.linked = this.rotation
  }
  add(...children: Object3D[]) {
    for (const node of children) {
      node.removeFromParent()
      node.parent = this
      this.children.push(node)
    }
    return this
  }
  remove(...children: Object3D[]) {
    for (const node of children) {
      const i = this.children.indexOf(node)
      if (i >= 0) {
        this.children.splice(i, 1)
        node.parent = null
      }
    }
    return this
  }
  removeFromParent() {
    this.parent?.remove(this)
    return this
  }
  clear() {
    for (const node of this.children) node.parent = null
    this.children.length = 0
    return this
  }
  getObjectByName(name: string): Object3D | undefined {
    if (this.name === name) return this
    for (const child of this.children) {
      const found = child.getObjectByName(name)
      if (found) return found
    }
  }
  traverse(visit: (node: Object3D) => void) {
    visit(this)
    for (const child of this.children) child.traverse(visit)
  }
  traverseVisible(visit: (node: Object3D) => void) {
    if (this.visible) {
      visit(this)
      for (const child of this.children) child.traverseVisible(visit)
    }
  }
  updateMatrix() {
    this.matrix.compose(this.position, this.quaternion, this.scale)
    this.matrixWorldNeedsUpdate = true
  }
  protected sync() {
    if (this.matrixAutoUpdate) this.updateMatrix()
    if (this.matrixWorldAutoUpdate) {
      if (this.parent) this.matrixWorld.multiplyMatrices(this.parent.matrixWorld, this.matrix)
      else this.matrixWorld.copy(this.matrix)
    }
    this.matrixWorldNeedsUpdate = false
  }
  updateMatrixWorld(force = false) {
    if (this.matrixAutoUpdate || this.matrixWorldNeedsUpdate || force) {
      this.sync()
      force = true
    }
    for (let i = 0; i < this.children.length; i++) this.children[i]!.updateMatrixWorld(force)
  }
  updateWorldMatrix(parents: boolean, children: boolean) {
    if (parents) this.parent?.updateWorldMatrix(true, false)
    this.sync()
    if (children) for (const child of this.children) child.updateWorldMatrix(false, true)
  }
  getWorldPosition(out: Vector3) {
    this.updateWorldMatrix(true, false)
    return out.setFromMatrixPosition(this.matrixWorld)
  }
  getWorldQuaternion(out: Quaternion) {
    this.updateWorldMatrix(true, false)
    return out.setFromRotationMatrix(this.matrixWorld, true)
  }
  getWorldScale(out: Vector3) {
    this.updateWorldMatrix(true, false)
    out.setFromMatrixScale(this.matrixWorld)
    if (this.matrixWorld.determinant() < 0) out.x = -out.x
    return out
  }
  worldToLocal(p: Vector3) {
    this.updateWorldMatrix(true, false)
    return p.applyMatrix4(basis.copy(this.matrixWorld).invert())
  }
  lookAt(target: Vector3 | number, b?: number, c?: number) {
    if (typeof target === 'number') goal.set(target, b!, c!)
    else goal.copy(target)
    // A standalone camera is already in world space. Avoid composing and
    // inverting the old pose just before replacing its orientation.
    if (
      this instanceof Camera &&
      !this.parent &&
      this.matrixAutoUpdate &&
      this.matrixWorldAutoUpdate
    ) {
      z.subVectors(this.position, goal)
      // Level turn around world Y. The right axis is perpendicular in XZ
      // and the up axis is unchanged, so no basis or matrix is needed.
      if (z.y === 0 && (z.x || z.z) && this.up.x === 0 && this.up.y === 1 && this.up.z === 0) {
        this.quaternion.setFromAxisAngle(this.up, Math.atan2(z.x, z.z))
        return
      }
    } else z.subVectors(this.getWorldPosition(eye), goal)
    if (!(this instanceof Camera)) z.negate()
    if (!z.lengthSq()) z.z = 1
    z.normalize()
    const up = this instanceof Camera ? this.up : worldUp
    x.crossVectors(up, z)
    if (!x.lengthSq()) {
      if (Math.abs(up.z) === 1) z.x += 0.0001
      else z.z += 0.0001
      x.crossVectors(up, z.normalize())
    }
    x.normalize()
    y.crossVectors(z, x)
    this.quaternion.setFromRotationMatrix(basis.makeBasis(x, y, z))
    if (this.parent)
      this.quaternion.copy(
        this.parent.getWorldQuaternion(parentRotation).invert().multiply(this.quaternion)
      )
  }
  raycast(_ray: Raycaster, _hits: Intersection[]) {}
}
const worldUp = new Vector3(0, 1, 0)
export class Group extends Object3D {}
export class Bone extends Object3D {}
export class Scene extends Object3D {}
export class Camera extends Object3D {
  readonly matrixWorldInverse = new Matrix4()
  readonly projectionMatrix = new Matrix4()
  readonly projectionMatrixInverse = new Matrix4()
  readonly up = new Vector3(0, 1, 0)
  zoom = 1
  constructor(
    public near = 0.1,
    public far = 2000
  ) {
    super()
  }
  protected override sync() {
    super.sync()
    this.matrixWorldInverse.copy(this.matrixWorld).invert()
  }
  getWorldDirection(out: Vector3) {
    this.updateWorldMatrix(true, false)
    return out.setFromMatrixColumn(this.matrixWorld, 2).normalize().negate()
  }
  protected copyPose(c: Camera) {
    this.position.copy(c.position)
    this.rotation.copy(c.rotation)
    this.scale.copy(c.scale)
    this.up.copy(c.up)
    this.zoom = c.zoom
    this.projectionMatrix.copy(c.projectionMatrix)
    this.projectionMatrixInverse.copy(c.projectionMatrixInverse)
    this.updateMatrixWorld()
    return this
  }
}
export class PerspectiveCamera extends Camera {
  private view?: { width: number; height: number; x: number; y: number; w: number; h: number }
  constructor(
    public fov = 50,
    public aspect = 1,
    near = 0.1,
    far = 2000
  ) {
    super(near, far)
    this.updateProjectionMatrix()
  }
  setViewOffset(width: number, height: number, x: number, y: number, w: number, h: number) {
    this.aspect = width / height
    this.view = { width, height, x, y, w, h }
    this.updateProjectionMatrix()
  }
  updateProjectionMatrix() {
    const { near: n, far: f, view } = this
    let top = (n * Math.tan((this.fov * Math.PI) / 360)) / this.zoom,
      height = 2 * top,
      width = height * this.aspect,
      left = -width / 2
    if (view) {
      left += (view.x * width) / view.width
      top -= (view.y * height) / view.height
      width *= view.w / view.width
      height *= view.h / view.height
    }
    const a = (2 * n) / width,
      b = (2 * n) / height,
      u = (2 * left) / width + 1,
      v = (2 * top) / height - 1,
      c = -(f + n) / (f - n),
      d = (-2 * f * n) / (f - n)
    this.projectionMatrix.set(a, 0, u, 0, 0, b, v, 0, 0, 0, c, d, 0, 0, -1, 0)
    this.projectionMatrixInverse.set(
      1 / a,
      0,
      0,
      u / a,
      0,
      1 / b,
      0,
      v / b,
      0,
      0,
      0,
      -1,
      0,
      0,
      1 / d,
      c / d
    )
  }
  clone() {
    const c = new PerspectiveCamera(this.fov, this.aspect, this.near, this.far)
    c.view = this.view
    return c.copyPose(this)
  }
}
export class OrthographicCamera extends Camera {
  readonly isOrthographicCamera = true
  constructor(
    public left = -1,
    public right = 1,
    public top = 1,
    public bottom = -1,
    near = 0.1,
    far = 2000
  ) {
    super(near, far)
    this.updateProjectionMatrix()
  }
  updateProjectionMatrix() {
    const { near: n, far: f, left: l, right: r, top: t, bottom: b, zoom } = this
    this.projectionMatrix.set(
      (2 * zoom) / (r - l),
      0,
      0,
      (-zoom * (r + l)) / (r - l),
      0,
      (2 * zoom) / (t - b),
      0,
      (-zoom * (t + b)) / (t - b),
      0,
      0,
      -2 / (f - n),
      -(f + n) / (f - n),
      0,
      0,
      0,
      1
    )
    this.projectionMatrixInverse.copy(this.projectionMatrix).invert()
  }
  clone() {
    return new OrthographicCamera(
      this.left,
      this.right,
      this.top,
      this.bottom,
      this.near,
      this.far
    ).copyPose(this)
  }
}

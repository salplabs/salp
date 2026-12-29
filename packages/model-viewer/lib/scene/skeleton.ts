import {
  Bone,
  type Euler,
  Group,
  Matrix4,
  Quaternion,
  Vector3,
  type Object3D
} from '@salpland/scene'

// Two queues: writes to local transforms, then actual world updates (including
// descendants). Multiple edits and repeated CPU queries coalesce before draw.
class Slots {
  readonly indices: Uint32Array
  private readonly marked: Uint8Array
  count = 0
  constructor(n: number) {
    this.indices = new Uint32Array(n)
    this.marked = new Uint8Array(n)
  }
  has(i: number) {
    return this.marked[i] !== 0
  }
  add(i: number) {
    if (this.marked[i]) return
    this.marked[i] = 1
    this.indices[this.count++] = i
  }
  clear() {
    for (let i = 0; i < this.count; i++) this.marked[this.indices[i]!] = 0
    this.count = 0
  }
}

class Translation extends Vector3 {
  constructor(
    readonly joint: Joint,
    readonly offset: number
  ) {
    super()
  }
}
class Rotation extends Quaternion {
  constructor(
    readonly joint: Joint,
    readonly offset: number
  ) {
    super()
  }
  // For a hinge the other axes have identity rotations in every order.
  // Write the column directly, marking its joint once instead of calling
  // four independent component setters per sample.
  override setFromEuler(e: Euler) {
    const x = e.x,
      y = e.y,
      z = e.z
    if (x !== 0 ? y !== 0 || z !== 0 : y !== 0 && z !== 0) return super.setFromEuler(e)
    const angle = (x + y + z) * 0.5
    const sine = Math.sin(angle)
    const a = x === 0 ? 0 : sine,
      b = y === 0 ? 0 : sine,
      c = z === 0 ? 0 : sine,
      d = Math.cos(angle)
    const { values, local } = this.joint.tree
    const i = this.offset
    if (values[i] !== a || values[i + 1] !== b || values[i + 2] !== c || values[i + 3] !== d) {
      values[i] = a
      values[i + 1] = b
      values[i + 2] = c
      values[i + 3] = d
      local.add(this.joint.index)
    }
    if (this.linked) this.linked.stale = this.linked !== e
    return this
  }
}
// Install once per prototype. Vector constructors write before the column
// exists, so initialize identity in the storage instead.
function components(prototype: object, names: string) {
  for (let i = 0; i < names.length; i++)
    Object.defineProperty(prototype, names[i]!, {
      get(this: Translation | Rotation) {
        return this.joint.tree.values[this.offset + i]
      },
      set(this: Translation | Rotation, value: number) {
        const joint = this.joint
        if (!joint) return
        const { values, local } = joint.tree
        if (values[this.offset + i] !== value) {
          values[this.offset + i] = value
          local.add(joint.index)
        }
      }
    })
}
components(Translation.prototype, 'xyz')
components(Rotation.prototype, 'xyzw')

class Joint extends Bone {
  override readonly position: Vector3
  override readonly scale: Vector3
  override readonly quaternion: Quaternion
  constructor(
    readonly tree: Skeleton,
    readonly index: number
  ) {
    super()
    const i = index * 10
    tree.values.fill(1, i + 3, i + 6)
    tree.values[i + 9] = 1
    this.position = new Translation(this, i)
    this.scale = new Translation(this, i + 3)
    this.quaternion = new Rotation(this, i + 6)
    this.rotation.linked = this.quaternion
    this.quaternion.linked = this.rotation
  }
  override updateMatrix() {
    const v = this.tree.values,
      i = this.index * 10
    this.matrix.composeValues(
      v[i]!,
      v[i + 1]!,
      v[i + 2]!,
      v[i + 3]!,
      v[i + 4]!,
      v[i + 5]!,
      v[i + 6]!,
      v[i + 7]!,
      v[i + 8]!,
      v[i + 9]!
    )
    this.matrixWorldNeedsUpdate = true
  }
  protected override sync() {
    super.sync()
    this.tree.world.add(this.index)
  }
  override add(...nodes: Object3D[]) {
    // Locators and user attachments may change independently of their bones.
    if (this.tree.ready) this.tree.external = true
    return super.add(...nodes)
  }
  override remove(...nodes: Object3D[]) {
    if (this.tree.ready) this.tree.external = true
    return super.remove(...nodes)
  }
}

export class Skeleton extends Group {
  readonly values: Float64Array
  readonly local: Slots
  readonly world: Slots
  readonly joints: Bone[] = []
  readonly surfaces: Object3D[] = []
  private readonly previous = new Matrix4()
  ready = false
  external = false
  constructor(n: number) {
    super()
    this.values = new Float64Array(n * 10)
    this.local = new Slots(n)
    this.world = new Slots(n)
    for (let i = 0; i < n; i++) this.joints.push(new Joint(this, i))
  }
  override add(...nodes: Object3D[]) {
    super.add(...nodes)
    for (const node of nodes) {
      if (node instanceof Joint) {
        if (this.ready) this.external = true
      } else this.surfaces.push(node)
    }
    return this
  }
  override remove(...nodes: Object3D[]) {
    super.remove(...nodes)
    for (const node of nodes) {
      if (node instanceof Joint) {
        if (this.ready) this.external = true
      } else {
        const i = this.surfaces.indexOf(node)
        if (i >= 0) this.surfaces.splice(i, 1)
      }
    }
    return this
  }
  override clear() {
    this.surfaces.length = 0
    this.external = true
    return super.clear()
  }
  // The owner retains root identity across a topology replacement. Old joint
  // handles may still exist in the editor, so never reuse their column slots.
  retire() {
    this.external = true
    this.joints.length = 0
  }
  override updateMatrixWorld(force = false) {
    if (this.matrixAutoUpdate || this.matrixWorldNeedsUpdate || force) this.sync()
    const { local, joints } = this
    let dense = !this.ready || this.external || local.count * 4 >= joints.length
    for (let i = 0; i < 16 && !dense; i++)
      dense = this.previous.elements[i] !== this.matrixWorld.elements[i]
    if (dense) {
      this.previous.copy(this.matrixWorld)
      for (let i = 0; i < this.children.length; i++) this.children[i]!.updateMatrixWorld(true)
    } else {
      for (let i = 0; i < local.count; i++) {
        const joint = joints[local.indices[i]!]!
        let parent = joint.parent
        while (parent instanceof Joint && !local.has(parent.index)) parent = parent.parent
        if (!(parent instanceof Joint)) joint.updateMatrixWorld(true)
      }
      for (let i = 0; i < this.surfaces.length; i++) this.surfaces[i]!.updateMatrixWorld(true)
    }
    local.clear()
    this.ready = true
  }
}

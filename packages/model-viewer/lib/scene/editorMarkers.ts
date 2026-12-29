import {
  DynamicDrawUsage,
  Group,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  Ray,
  Sphere,
  SphereGeometry,
  Vector3,
  type Object3D
} from '@salpland/scene'

const styles = [
  [0.18, 0x4f6dff, 0.9, 0],
  [0.18, 0xf59e0b, 1, 0],
  [0.3, 0xff9f43, 0.95, 1000],
  [0.525, 0xf97316, 1, 1001]
] as const

/** Only editor viewports showing helpers own these batches. Targets are
 * regrouped on selection changes, never during animation or pointer moves. */
export class EditorMarkers {
  readonly group = new Group()
  private readonly sphere = new Sphere()
  private readonly point = new Vector3()
  private readonly inverse = new Matrix4()
  private readonly local = new Ray()
  private readonly batches = styles.map(([radius, color, opacity, order]) => ({
    radius,
    color,
    opacity,
    order,
    targets: [] as Object3D[],
    mesh: undefined as InstancedMesh<SphereGeometry, MeshBasicMaterial> | undefined
  }))
  bones(bones: ReadonlyMap<string, Object3D>, visible: boolean, keyed?: Set<string>) {
    const normal = this.batches[0]!.targets,
      highlighted = this.batches[1]!.targets
    normal.length = highlighted.length = 0
    for (const [name, bone] of bones) {
      if (keyed?.has(name)) highlighted.push(bone)
      else if (visible) normal.push(bone)
    }
  }
  locators(locators: readonly Object3D[], visible: boolean, selected?: Object3D) {
    const normal = this.batches[2]!.targets,
      active = this.batches[3]!.targets
    normal.length = active.length = 0
    for (const locator of locators) {
      if (locator === selected) active.push(locator)
      else if (visible) normal.push(locator)
    }
  }
  sync(scene: Object3D) {
    if (this.group.parent !== scene) scene.add(this.group)
    for (const batch of this.batches) {
      const { targets, radius, color, opacity, order } = batch
      let mesh = batch.mesh
      if (!targets.length) {
        if (mesh) mesh.visible = false
        continue
      }
      if (!mesh || mesh.instanceMatrix.count < targets.length) {
        const geometry = mesh?.geometry ?? new SphereGeometry(radius, order ? 8 : 10, 6)
        const material =
          mesh?.material ??
          new MeshBasicMaterial({
            color,
            opacity,
            transparent: true,
            depthTest: !order,
            depthWrite: !order
          })
        const capacity = Math.max(targets.length, (mesh?.instanceMatrix.count ?? 0) * 2)
        mesh?.removeFromParent()
        mesh?.dispose()
        batch.mesh = mesh = new InstancedMesh(geometry, material, capacity)
        mesh.instanceMatrix.setUsage(DynamicDrawUsage)
        mesh.frustumCulled = false
        mesh.renderOrder = order
        this.group.add(mesh)
      }
      mesh.visible = true
      let count = 0
      for (const target of targets) {
        let node: Object3D | null = target
        while (node?.visible) node = node.parent
        if (!node) mesh.setMatrixAt(count++, target.matrixWorld)
      }
      mesh.count = count
      if (count) {
        mesh.instanceMatrix.clearUpdateRanges()
        if (count < mesh.instanceMatrix.count) mesh.instanceMatrix.addUpdateRange(0, count * 16)
        mesh.instanceMatrix.needsUpdate = true
      }
    }
  }
  pick(ray: Ray, limit: number) {
    let best: Object3D | undefined
    for (const { radius, targets } of this.batches) {
      this.sphere.radius = radius
      for (const target of targets) {
        const world = target.matrixWorld
        // Most rays miss. Reject against a conservative world sphere before
        // solving the exact local sphere for scaled and sheared hierarchies.
        this.point.setFromMatrixPosition(world)
        const e = world.elements
        const norm =
          e[0] ** 2 +
          e[1] ** 2 +
          e[2] ** 2 +
          e[4] ** 2 +
          e[5] ** 2 +
          e[6] ** 2 +
          e[8] ** 2 +
          e[9] ** 2 +
          e[10] ** 2
        if (ray.distanceSqToPoint(this.point) > radius * radius * norm) continue
        let node: Object3D | null = target
        while (node?.visible) node = node.parent
        if (node || world.determinant() === 0) continue
        this.local.copy(ray).applyMatrix4(this.inverse.copy(world).invert())
        if (!this.local.intersectSphere(this.sphere, this.point)) continue
        const distance = this.point.applyMatrix4(world).distanceTo(ray.origin)
        if (distance <= limit) {
          limit = distance
          best = target
        }
      }
    }
    if (!best) return null
    if (best.userData.locatorName !== undefined)
      return {
        bone: best.userData.boneName as string,
        cube: null,
        locator: best.userData.locatorName as string
      }
    return { bone: best.name.slice('#pivot.'.length), cube: null }
  }
  dispose() {
    this.group.removeFromParent()
    for (const { mesh } of this.batches) {
      mesh?.geometry.dispose()
      mesh?.material.dispose()
      mesh?.dispose()
    }
  }
}

import type { EntityDraw, EntityMesh } from '@salpland/pyrosome/entity'

// Order is fixed by the view, including ties. One buffer per geometry stores
// all poses followed by each instance's original clip and world matrices.
// A material or ordering boundary splits draws without copying the geometry.
type Group = { count: number; used: number; frame: number; mesh?: EntityMesh }
function fits(a: EntityDraw, b: EntityDraw) {
  if (
    a.blend ||
    b.blend ||
    a.cull !== b.cull ||
    a.mirrored !== b.mirrored ||
    a.first !== b.first ||
    a.count !== b.count ||
    a.images.length !== b.images.length
  )
    return false
  for (let i = 0; i < a.images.length; i++) if (a.images[i] !== b.images[i]) return false
  for (let i = 32; i < 56; i++) if (a.params[i] !== b.params[i]) return false
  return true
}
function allocate(first: EntityMesh, count: number) {
  const n = first.visibility.length
  const instances = new Float32Array(count * 4)
  for (let i = 0; i < count; i++) {
    instances[4 * i] = 3 * n * count + 8 * i
    instances[4 * i + 3] = n * i + 1
  }
  const pad = (n: number) => (n <= 4096 ? n : Math.ceil(n / 4096) * 4096)
  return {
    ...first,
    instances,
    pose: new Float32Array(4 * pad(count * (3 * n + 8))),
    visibility: new Uint8Array(pad(count * n)),
    poseVersion: 0,
    stateVersion: 0,
    poseStart: undefined,
    poseEnd: undefined,
    stateSlot: undefined
  }
}
export class SharedRigs {
  private groups = new WeakMap<Uint32Array, Group>()
  private runs: EntityDraw[] = []
  private frame = 0
  clear() {
    this.runs.length = 0
  }
  collect(source: readonly EntityDraw[]) {
    const frame = ++this.frame
    for (let i = 0; i < source.length; i++) {
      const m = source[i]!.mesh
      if (m.shared) {
        let group = this.groups.get(m.indices)
        if (!group) this.groups.set(m.indices, (group = { used: 0, count: 0, frame: 0 }))
        if (group.frame !== frame) {
          group.count = 0
          group.frame = frame
          group.used = -1
        }
        group.count++
      }
    }
    let used = 0
    for (let i = 0; i < source.length;) {
      const first = source[i]!
      const m = first.mesh
      const group = m.shared ? this.groups.get(m.indices) : undefined
      if (!group || group.count * (m.visibility.length * 3 + 8) > 4 * 1024 * 1024) {
        const run = (this.runs[used++] ??= { ...first })
        Object.assign(run, first)
        run.startInstance = first.startInstance
        run.instanceCount = first.instanceCount
        i++
        continue
      }
      if (group.used === -1) {
        if (!group.mesh || group.mesh.instances!.length !== 4 * group.count)
          group.mesh = allocate(m, group.count)
        group.used = 0
        group.mesh.poseVersion!++
        group.mesh.stateVersion!++
      }
      const mesh = group.mesh!
      const start = group.used
      const n = m.visibility.length
      do {
        const draw = source[i++]!
        const slot = group.used++
        mesh.pose.set(draw.mesh.pose, slot * n * 12)
        mesh.visibility.set(draw.mesh.visibility, slot * n)
        const dest = group.count * n * 12 + slot * 32
        for (let j = 0; j < 32; j++) mesh.pose[dest + j] = draw.params[j]!
      } while (
        i < source.length &&
        source[i]!.mesh.shared &&
        source[i]!.mesh.indices === m.indices &&
        fits(first, source[i]!)
      )
      const run = (this.runs[used] ??= { ...first })
      Object.assign(run, first)
      run.mesh = mesh
      run.startInstance = start
      run.instanceCount = group.used - start
      used++
    }
    this.runs.length = used
    return this.runs
  }
}

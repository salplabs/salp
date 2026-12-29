import type { EntityDraw, EntityMesh } from '@salpland/pyrosome/entity'

// Keep the original rigid vertices. Only bone and vertex indices need rebasing.
// Bound rebuild work when a member leaves the scene or changes geometry.
const PAGE = 128
const MIN = 8

function eligible(draw: EntityDraw) {
  return (
    !draw.blend &&
    !draw.first &&
    draw.count === draw.mesh.indices.length &&
    draw.mesh.pose.length === 12 &&
    draw.mesh.visibility.length === 1 &&
    draw.mesh.bones.length <= 2048 &&
    (!!draw.mesh.edits || !!draw.mesh.instances)
  )
}

function compatible(a: EntityDraw, b: EntityDraw) {
  if (
    !eligible(b) ||
    !!a.mesh.instances !== !!b.mesh.instances ||
    (a.mesh.instances && a.mesh.positions !== b.mesh.positions) ||
    a.cull !== b.cull ||
    a.mirrored !== b.mirrored ||
    a.images.length !== b.images.length
  )
    return false
  for (let i = 0; i < a.images.length; i++) if (a.images[i] !== b.images[i]) return false
  if (a.params === b.params) return true
  for (let i = 0; i < 56; i++) if (a.params[i] !== b.params[i]) return false
  return true
}

// Keep order even at equal depth. Only share a template if adding the
// uploaded float32 translations reproduces every authored vertex exactly.
function repeated(members: EntityMesh[], vertices: number) {
  const first = members[0]!
  if (first.instances) {
    const data = new Float32Array(members.reduce((n, m) => n + m.instances!.length, 0))
    let start = 0
    for (let i = 0; i < members.length; i++) {
      const src = members[i]!.instances!
      data.set(src, start)
      for (let j = start + 3; j < start + src.length; j += 4) data[j] = -1 - i
      start += src.length
    }
    return data
  }
  if (vertices % 24 || first.bones.length < 24) return
  const offsets = new Float32Array(vertices / 6)
  let dst = 0
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!
    if (m.bones.length % 24 || m.indices.length !== m.bones.length * 1.5) return
    for (let v = 0; v < m.bones.length; v += 24) {
      for (let k = 0; k < 3; k++) offsets[dst + k] = m.positions[3 * v + k]! - first.positions[k]!
      offsets[dst + 3] = -1 - i
      for (let k = 0; k < 72; k++) {
        if (
          m.normals[v * 3 + k] !== first.normals[k] ||
          m.positions[v * 3 + k] !== Math.fround(first.positions[k]! + offsets[dst + (k % 3)]!)
        )
          return
      }
      for (let k = 0; k < 48; k++) if (m.uvs[v * 2 + k] !== first.uvs[k]) return
      for (let k = 0; k < 36; k++)
        if (first.indices[k]! >= 24 || m.indices[v * 1.5 + k] !== first.indices[k]! + v) return
      dst += 4
    }
  }
  return offsets
}

function combine(list: readonly EntityDraw[], start: number, end: number) {
  let vertices = 0,
    indices = 0
  const members: EntityMesh[] = []
  const versions = new Uint32Array((end - start) * 4)
  for (let i = start; i < end; i++) {
    const m = list[i]!.mesh
    vertices += m.bones.length
    indices += m.indices.length
    members.push(m)
    if (m.edits) for (let k = 0; k < 4; k++) versions[(i - start) * 4 + k] = m.edits![k]!.version
  }
  const instances = repeated(members, vertices)
  if (instances) {
    vertices = 24
    indices = 36
  }
  const mesh: EntityMesh = {
    instances,
    positions: new Float32Array(vertices * 3),
    normals: new Float32Array(vertices * 3),
    uvs: new Float32Array(vertices * 2),
    bones: new Uint16Array(vertices),
    indices: new Uint32Array(indices),
    pose: new Float32Array(members.length * 12),
    visibility: new Uint8Array(members.length),
    poseVersion: 0,
    stateVersion: 0
  }
  if (instances) {
    const first = members[0]!
    mesh.positions.set(first.positions.subarray(0, 72))
    mesh.normals.set(first.normals.subarray(0, 72))
    mesh.uvs.set(first.uvs.subarray(0, 48))
    mesh.indices.set(first.indices.subarray(0, 36))
  } else {
    let v = 0,
      j = 0
    for (let i = 0; i < members.length; i++) {
      const m = members[i]!
      mesh.positions.set(m.positions, v * 3)
      mesh.normals.set(m.normals, v * 3)
      mesh.uvs.set(m.uvs, v * 2)
      mesh.bones.fill(i, v, v + m.bones.length)
      for (let k = 0; k < m.indices.length; k++) mesh.indices[j++] = v + m.indices[k]!
      v += m.bones.length
    }
  }
  const draw: EntityDraw = { ...list[start]!, mesh, count: indices }
  return { members, versions, draw, poses: new Float64Array(members.length).fill(-1) }
}

type Page = ReturnType<typeof combine>
function matches(page: Page, list: readonly EntityDraw[], start: number, end: number) {
  if (page.members.length !== end - start) return false
  for (let i = start; i < end; i++) {
    const m = list[i]!.mesh
    if (page.members[i - start] !== m) return false
    if (m.edits)
      for (let k = 0; k < 4; k++)
        if (page.versions[(i - start) * 4 + k] !== m.edits![k]!.version) return false
  }
  return true
}

/** Preserve draw order, including coplanar faces. A different clip transform,
 * material, pipeline or translucent pass ends a run, even for identical meshes. */
export class RigBatches {
  private pages: Page[] = []
  private draws: EntityDraw[] = []
  collect(list: readonly EntityDraw[]) {
    let used = 0,
      count = 0
    for (let i = 0; i < list.length;) {
      const first = list[i]!
      let end = i + 1
      if (eligible(first))
        while (end < list.length && end - i < PAGE && compatible(first, list[end]!)) end++
      if (end - i < MIN) {
        while (i < end) this.draws[count++] = list[i++]!
        continue
      }
      let page = this.pages[used]
      if (!page || !matches(page, list, i, end)) this.pages[used] = page = combine(list, i, end)
      used++
      const { draw, members, poses } = page
      draw.params = first.params
      draw.images = first.images
      draw.cull = first.cull
      draw.mirrored = first.mirrored
      const mesh = draw.mesh
      for (let j = 0; j < members.length; j++) {
        const m = members[j]!
        if (m.poseVersion === undefined || poses[j] !== m.poseVersion) {
          mesh.pose.set(m.pose, 12 * j)
          poses[j] = m.poseVersion ?? -1
          mesh.poseVersion!++
        }
        if (mesh.visibility[j] !== m.visibility[0]) {
          mesh.visibility[j] = m.visibility[0]!
          mesh.stateVersion!++
        }
      }
      this.draws[count++] = draw
      i = end
    }
    this.pages.length = used
    this.draws.length = count
    return this.draws
  }
}

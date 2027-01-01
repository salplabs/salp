import type { IGeoSchema, ICubeSchema } from '../schema/model'

// A structured clone of every small nested array stalls the sender. Keep
// authored precision through the transfer. Any bone with custom faces or
// cube transforms travels unchanged, including malformed input for diagnostics.
export interface BoxTransfer {
  counts: Uint32Array<ArrayBuffer>
  /** Shares the counts transfer. Zero inherits, one disables, two enables. */
  mirrors: Uint8Array<ArrayBuffer>
  values: Float64Array<ArrayBuffer>
}
export function packBoxes(input: IGeoSchema, count: number) {
  const bones = input.bones!
  const counts = new Uint32Array(new ArrayBuffer(bones.length * 4 + count), 0, bones.length)
  const mirrors = new Uint8Array(counts.buffer, counts.byteLength)
  const values = new Float64Array(count * 8)
  const stripped = bones.slice()
  let at = 0
  next: for (let i = 0; i < bones.length; i++) {
    const bone = bones[i]!,
      cubes = bone.cubes
    if (!cubes?.length) continue
    const base = at
    for (let j = 0; j < cubes.length; j++) {
      const c = cubes[j]!,
        p = c.origin,
        s = c.size,
        u = c.uv
      if (
        c.rotation ||
        (c.mirror !== undefined && typeof c.mirror !== 'boolean') ||
        c.inflate !== undefined ||
        !Array.isArray(p) ||
        !Array.isArray(s) ||
        !Array.isArray(u) ||
        p.length !== 3 ||
        s.length !== 3 ||
        u.length !== 2 ||
        typeof p[0] !== 'number' ||
        typeof p[1] !== 'number' ||
        typeof p[2] !== 'number' ||
        typeof s[0] !== 'number' ||
        typeof s[1] !== 'number' ||
        typeof s[2] !== 'number' ||
        typeof u[0] !== 'number' ||
        typeof u[1] !== 'number'
      ) {
        at = base
        continue next
      }
      mirrors[at / 8] = c.mirror === undefined ? 0 : c.mirror ? 2 : 1
      values[at++] = p[0]
      values[at++] = p[1]
      values[at++] = p[2]
      values[at++] = s[0]
      values[at++] = s[1]
      values[at++] = s[2]
      values[at++] = u[0]
      values[at++] = u[1]
    }
    counts[i] = cubes.length
    stripped[i] = { ...bone, cubes: undefined }
  }
  if (!at) return
  return { geometry: { ...input, bones: stripped }, boxes: { counts, values, mirrors } }
}

// One cursor belongs to one compile. The compiler consumes cubes in source
// order and never retains a reference to the source record.
export function boxCursor(boxes: BoxTransfer): () => ICubeSchema {
  const cube = {
    origin: [0, 0, 0],
    size: [0, 0, 0],
    uv: [0, 0],
    mirror: undefined as boolean | undefined
  } satisfies ICubeSchema
  const v = boxes.values
  let i = 0
  return () => {
    const mirror = boxes.mirrors[i / 8]
    cube.mirror = mirror ? mirror === 2 : undefined
    cube.origin[0] = v[i++]!
    cube.origin[1] = v[i++]!
    cube.origin[2] = v[i++]!
    cube.size[0] = v[i++]!
    cube.size[1] = v[i++]!
    cube.size[2] = v[i++]!
    cube.uv[0] = v[i++]!
    cube.uv[1] = v[i++]!
    return cube
  }
}

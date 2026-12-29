/** Column-major affine transforms. Each column's fourth lane stores one translation component. */
export const POSE_FLOATS = 12
export function packAffine(out: Float64Array, offset: number, m: ArrayLike<number>) {
  for (let col = 0; col < 3; col++) {
    const i = col * 4
    out[offset + i] = m[i]!
    out[offset + i + 1] = m[i + 1]!
    out[offset + i + 2] = m[i + 2]!
    out[offset + i + 3] = m[12 + col]!
  }
}

/** Multiply the model-relative bone matrix by its packed inverse bind directly into GPU storage.
 * Compare at storage precision, otherwise an unchanged fractional pose dirties every frame.
 */
export function writeSkinMatrix(
  data: Float32Array,
  offset: number,
  m: ArrayLike<number>,
  bind: Float64Array
): boolean {
  let changed = false
  for (let c = 0; c < 12; c += 4) {
    const i = offset + c
    const x = bind[i]!,
      y = bind[i + 1]!,
      z = bind[i + 2]!
    const a = Math.fround(m[0]! * x + m[4]! * y + m[8]! * z)
    const b = Math.fround(m[1]! * x + m[5]! * y + m[9]! * z)
    const d = Math.fround(m[2]! * x + m[6]! * y + m[10]! * z)
    const row = c >> 2
    const t = Math.fround(
      m[row]! * bind[offset + 3]! +
        m[row + 4]! * bind[offset + 7]! +
        m[row + 8]! * bind[offset + 11]! +
        m[row + 12]!
    )
    if (data[i] === a && data[i + 1] === b && data[i + 2] === d && data[i + 3] === t) continue
    data[i] = a
    data[i + 1] = b
    data[i + 2] = d
    data[i + 3] = t
    changed = true
  }
  return changed
}

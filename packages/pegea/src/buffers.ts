/** Empty buffers share storage until their first write. */
export const empty = new Int32Array(0)

export function grow(data: Int32Array, size = Math.max(16, data.length * 2)) {
  const result = new Int32Array(size)
  result.set(data)
  return result
}

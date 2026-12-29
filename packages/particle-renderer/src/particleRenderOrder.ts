import type { Vector3 } from '@salpland/pyrosome/spatial'

/** The live prefix of the key column becomes the exact permutation of active indices. */
export class ParticleRenderOrder {
  private distances = new Float64Array(0)
  private keys: Uint16Array | Uint32Array = new Uint16Array(0)
  private scratch = new Uint32Array(0)
  private counts = new Uint32Array(0)

  // Two stable byte passes group nearby finite distances. Quantization only
  // seeds the order: exact insertion repair below resolves every collision.
  private seed(n: number, low: number, high: number) {
    const { keys, scratch, counts, distances } = this
    counts.fill(0)
    const scale = 65535 / (high - low)
    for (let i = 0; i < n; i++) {
      const key = (keys[i] = Math.min(65535, (high - distances[i]!) * scale) >>> 0)
      counts[key & 255]!++
      counts[256 + (key >>> 8)]!++
    }
    let a = 0,
      b = 0
    for (let i = 0; i < 256; i++) {
      const x = counts[i]!,
        y = counts[i + 256]!
      counts[i] = a
      counts[i + 256] = b
      a += x
      b += y
    }
    // Carry the high byte with each active index. The low pass frees
    // the key column for the high pass and exact repair.
    for (let i = 0; i < n; i++) scratch[counts[keys[i]! & 255]!++] = i | ((keys[i]! & 0xff00) << 16)
    const index = keys
    for (let i = 0; i < n; i++) {
      const j = scratch[i]!
      index[counts[256 + (j >>> 24)]!++] = j & 0xffffff
    }

    // Stable radix passes already order all distance ties by active
    // index. Resolve only strict inversions before loading any objects.
    let shifts = 0,
      tail = distances[index[0]!]!
    for (let i = 1; i < n; i++) {
      const id = index[i]!,
        d = distances[id]!
      if (d <= tail) {
        tail = d
        continue
      }
      let j = i
      do {
        index[j] = index[j - 1]!
        j--
      } while (j > 0 && distances[index[j - 1]!]! < d)
      index[j] = id
      if ((shifts += i - j) > n * 4) return false
    }
    return true
  }

  private readonly compare = (left: number, right: number) =>
    this.distances[right]! - this.distances[left]!

  /** Reused until the next sort. Only the first n indices are live. */
  indices(
    n: number,
    capacity: number,
    camera: Vector3,
    positions: Float64Array,
    slots: Uint32Array
  ) {
    if (capacity > this.distances.length) this.distances = new Float64Array(capacity)
    if (this.keys.length < n) {
      this.keys =
        this.distances.length <= 65536
          ? new Uint16Array(this.distances.length)
          : new Uint32Array(this.distances.length)
    }
    const cameraX = camera.x
    const cameraY = camera.y
    const cameraZ = camera.z
    let low = Infinity,
      high = 0
    for (let index = 0; index < n; index++) {
      const offset = slots[index]! * 3
      const dx = positions[offset]! - cameraX
      const dy = positions[offset + 1]! - cameraY
      const dz = positions[offset + 2]! - cameraZ
      const distance = dx * dx + dy * dy + dz * dz
      // Use active order for both linear scans, even after arena slot churn.
      this.distances[index] = distance

      low = Math.min(distance, low)
      high = Math.max(distance, high)
    }
    if (n >= 256 && n <= 0x1000000 && Number.isFinite(high)) {
      if (this.scratch.length < n) {
        this.scratch = new Uint32Array(capacity)
        this.counts = new Uint32Array(512)
      }
      if (this.seed(n, low, high)) return this.keys
    }
    const ordered = this.fallback
    ordered.length = n
    for (let i = 0; i < n; i++) ordered[i] = i
    ordered.sort(this.compare)
    this.keys.set(ordered)
    return this.keys
  }

  private readonly fallback: number[] = []
}

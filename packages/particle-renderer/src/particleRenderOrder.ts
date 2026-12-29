import type { Vector3 } from '@salpland/pyrosome/spatial'
import type { ParticleState } from './arena'

/** Sort in numeric columns and gather each particle object once. */
export class ParticleRenderOrder {
  private readonly ordered: ParticleState[] = []
  private distances = new Float64Array(0)
  private keys: Uint16Array | Uint32Array = new Uint16Array(0)
  private scratch = new Uint32Array(0)
  private counts = new Uint32Array(0)

  // Two stable byte passes group nearby finite distances. Quantization only
  // seeds the order: exact insertion repair below resolves every collision.
  private seed(active: readonly ParticleState[], low: number, high: number) {
    const n = active.length
    if (this.keys.length < n) {
      this.keys =
        this.distances.length <= 65536
          ? new Uint16Array(this.distances.length)
          : new Uint32Array(this.distances.length)
      this.scratch = new Uint32Array(this.distances.length)
      this.counts = new Uint32Array(512)
    }
    const { keys, scratch, counts, ordered, distances } = this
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
    ordered.length = n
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
      if ((shifts += i - j) > n * 4) {
        for (let i = 0; i < n; i++) ordered[i] = active[i]!
        return ordered.sort(this.compareDistance)
      }
    }
    for (let i = 0; i < n; i++) ordered[i] = active[index[i]!]!
    return ordered
  }

  private readonly compareDistance = (left: ParticleState, right: ParticleState) =>
    this.distances[right.activeIndex]! - this.distances[left.activeIndex]!

  /**
   * `positions` is the arena's world-position column (three values per slot).
   * Without it, distances are read through each particle's vector view.
   */
  sort(
    active: readonly ParticleState[],
    capacity: number,
    camera: Vector3,
    positions?: Float64Array
  ): readonly ParticleState[] {
    const ordered = this.ordered
    if (capacity > this.distances.length) {
      this.distances = new Float64Array(capacity)
    }
    const cameraX = camera.x
    const cameraY = camera.y
    const cameraZ = camera.z
    let low = Infinity,
      high = 0
    for (let index = 0; index < active.length; index++) {
      const particle = active[index]!
      let distance: number
      if (positions) {
        // Same operation order as Vector3.distanceToSquared.
        const offset = particle.slot * 3
        const dx = positions[offset]! - cameraX
        const dy = positions[offset + 1]! - cameraY
        const dz = positions[offset + 2]! - cameraZ
        distance = dx * dx + dy * dy + dz * dz
      } else {
        distance = particle.worldPosition.distanceToSquared(camera)
      }
      // Use active order for both linear scans, even after arena slot churn.
      this.distances[index] = distance

      low = Math.min(distance, low)
      high = Math.max(distance, high)
    }
    // Skip histogram setup on small batches and never truncate an active index.
    if (active.length < 256 || active.length > 0x1000000 || !Number.isFinite(high)) {
      ordered.length = active.length
      for (let index = 0; index < active.length; index++) ordered[index] = active[index]!
      return ordered.sort(this.compareDistance)
    }
    return this.seed(active, low, high)
  }
}

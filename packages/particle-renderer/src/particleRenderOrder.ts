import type { Vector3 } from '@salpland/pyrosome/spatial'
import type { ParticleState } from './arena'

/** Retain coherent billboard order, repairing small crossings before a bounded sort. */
export class ParticleRenderOrder {
  private readonly ordered: ParticleState[] = []
  private distances = new Float64Array(0)
  private seen = new Uint8Array(0)
  private epoch = 0
  private keys = new Uint16Array(0)
  private scratch = new Uint32Array(0)
  private counts = new Uint32Array(0)

  // Two stable byte passes group nearby finite distances. Quantization only
  // seeds the order: exact insertion repair below resolves every collision.
  private seed(active: readonly ParticleState[], low: number, high: number) {
    const n = active.length
    if (this.keys.length < n) {
      this.keys = new Uint16Array(this.distances.length)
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
    for (let i = 0; i < n; i++) scratch[counts[keys[i]! & 255]!++] = i
    ordered.length = n
    for (let i = 0; i < n; i++) {
      const j = scratch[i]!
      ordered[counts[256 + (keys[j]! >>> 8)]!++] = active[j]!
    }
  }

  private readonly compare = (left: ParticleState, right: ParticleState) =>
    this.distances[right.activeIndex]! - this.distances[left.activeIndex]! ||
    left.activeIndex - right.activeIndex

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
    // Tiny batches cost less to sort directly than to maintain a temporal index.
    if (active.length < 64 || !Number.isFinite(high)) {
      ordered.length = active.length
      for (let index = 0; index < active.length; index++) ordered[index] = active[index]!
      return ordered.sort(this.compareDistance)
    }
    if (active.length >= 1024) {
      this.seed(active, low, high)
    } else {
      if (this.seen.length < capacity) this.seen = new Uint8Array(capacity)
      this.epoch = (this.epoch + 1) & 255
      if (this.epoch === 0) {
        this.seen.fill(0)
        this.epoch = 1
      }
      const epoch = this.epoch
      let count = 0
      for (let index = 0; index < ordered.length; index++) {
        const particle = ordered[index]!
        if (active[particle.activeIndex] !== particle) continue
        this.seen[particle.slot] = epoch
        ordered[count++] = particle
      }
      ordered.length = count
      for (const particle of active) {
        if (this.seen[particle.slot] !== epoch) ordered.push(particle)
      }
    }
    // Insertion repair exploits near-identical adjacent frames. A movement/camera
    // jump may destroy coherence, so cap shifts before using O(n log n) sorting.
    const budget = active.length * 4
    // The tail of the sorted prefix changes only on append. Holding its
    // distance avoids a second random arena lookup on each in-order pair.
    const distances = this.distances
    let tail = ordered[0]!.activeIndex
    let last = distances[tail]!
    let shifts = 0
    for (let index = 1; index < ordered.length; index++) {
      const particle = ordered[index]!
      let previous = index - 1
      const next = particle.activeIndex
      const d = distances[next]!
      if (d < last || (d === last && next > tail)) {
        last = d
        tail = next
        continue
      }
      do {
        ordered[previous + 1] = ordered[previous]!
        previous--
        shifts++
      } while (previous >= 0 && this.compare(ordered[previous]!, particle) > 0 && shifts < budget)
      ordered[previous + 1] = particle
      if (shifts >= budget) return ordered.sort(this.compare)
    }
    return ordered
  }
}

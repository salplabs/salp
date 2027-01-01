import type { Object3D } from '@salplabs/scene'

/** Poses kept: as many as the entity trace keeps frames. */
const FRAMES = 600
// 25 pages cover the ring exactly. A short playback only allocates its
// touched pages. No growing copy, even on large rigs.
const PAGE_FRAMES = 24
/** Position, rotation and scale per bone. */
const STRIDE = 9

/**
 * The bones' poses over the last seconds of play, stamped with the entity
 * time its trace uses, so a moment picked on the trace can be shown again.
 */
export class PoseHistory {
  /** Rings of the last moments: `times[slot]` and its pose, `stride` floats from `slot * stride`. */
  private readonly times = new Float64Array(FRAMES)
  private readonly pages: Float32Array[] = []
  private bones: readonly Object3D[] = []
  private stride = 0
  /** The slot of the oldest moment, and how many follow it. */
  private oldest = 0
  private count = 0

  /** Record `bones` posed at `time`; a new bone set starts the history over. */
  record(time: number, bones: readonly Object3D[]) {
    if (!this.follows(bones)) this.clear(bones)
    if (this.count && time <= this.times[this.slot(this.count - 1)]!) return
    const slot = this.slot(this.count)
    if (this.count < FRAMES) this.count++
    else this.oldest = this.slot(1)
    this.times[slot] = time
    const page = Math.floor(slot / PAGE_FRAMES)
    const poses = (this.pages[page] ??= new Float32Array(PAGE_FRAMES * this.stride))
    let at = (slot % PAGE_FRAMES) * this.stride
    for (let index = 0; index < bones.length; index++, at += STRIDE) {
      const { position, rotation, scale } = bones[index]!
      poses[at] = position.x
      poses[at + 1] = position.y
      poses[at + 2] = position.z
      poses[at + 3] = rotation.x
      poses[at + 4] = rotation.y
      poses[at + 5] = rotation.z
      poses[at + 6] = scale.x
      poses[at + 7] = scale.y
      poses[at + 8] = scale.z
    }
  }

  /** Pose the bones as they were at the last recorded moment not after `time`; false when none. */
  apply(time: number): boolean {
    if (!this.count) return false
    // The first moment after `time`; before the first one, the first pose shows.
    let low = 0
    let high = this.count
    while (low < high) {
      const middle = (low + high) >>> 1
      if (this.times[this.slot(middle)]! <= time) low = middle + 1
      else high = middle
    }
    const slot = this.slot(Math.max(0, low - 1))
    const poses = this.pages[Math.floor(slot / PAGE_FRAMES)]!
    const bones = this.bones
    let at = (slot % PAGE_FRAMES) * this.stride
    for (let index = 0; index < bones.length; index++, at += STRIDE) {
      const bone = bones[index]!
      bone.position.set(poses[at]!, poses[at + 1]!, poses[at + 2]!)
      bone.rotation.set(poses[at + 3]!, poses[at + 4]!, poses[at + 5]!)
      bone.scale.set(poses[at + 6]!, poses[at + 7]!, poses[at + 8]!)
    }
    return true
  }

  get size() {
    return this.count
  }

  clear(bones: readonly Object3D[] = []) {
    if (bones.length !== this.bones.length) this.pages.length = 0
    this.bones = [...bones]
    this.stride = bones.length * STRIDE
    this.oldest = 0
    this.count = 0
  }

  /** The ring slot of the `index`th moment, oldest first. */
  private slot(index: number): number {
    return (this.oldest + index) % FRAMES
  }

  private follows(bones: readonly Object3D[]): boolean {
    if (bones.length !== this.bones.length) return false
    for (let index = 0; index < bones.length; index++)
      if (bones[index] !== this.bones[index]) return false
    return true
  }
}

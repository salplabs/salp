import type { EntityDraw } from './entity'

/** One queue write per pass. Single draws borrow the source directly.
 * Binding ranges exclude the padding between aligned records. */
export class EntityUniforms {
  readonly stride: number
  private data = new Float32Array(0)
  constructor(alignment: number) {
    this.stride = Math.ceil(224 / alignment) * alignment
  }
  pack(list: readonly EntityDraw[]) {
    if (list.length === 1) return list[0]!.params
    const step = this.stride / 4
    if (this.data.length < step * list.length)
      this.data = new Float32Array(Math.max(step * list.length, 2 * this.data.length))
    for (let i = 0; i < list.length; i++) this.data.set(list[i]!.params, i * step)
    return this.data
  }
  clear() {
    this.data = new Float32Array(0)
  }
}

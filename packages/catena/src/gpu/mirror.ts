import type { SlotSet } from '../slots'

/** With more changed places than this, one large upload is cheaper than many small ones. */
const MOST_UPLOADS = 64

/** A buffer of the GPU that follows an array of the graph. */
export class Mirror {
  buffer!: GPUBuffer

  constructor(
    private readonly device: GPUDevice,
    /** The buffer is another one, which whatever refers to it has to know. */
    private readonly onNew?: () => void
  ) {}

  /** Create at first use, when the actual column size is known. */
  fit(data: Float32Array | Int32Array): boolean {
    if (this.buffer && data.byteLength <= this.buffer.size) return false
    this.buffer?.destroy()
    const { STORAGE, UNIFORM, VERTEX, COPY_DST } = GPUBufferUsage
    this.buffer = this.device.createBuffer({
      size: data.byteLength,
      // One kind for all of them, which costs nothing.
      usage: STORAGE | UNIFORM | VERTEX | COPY_DST
    })
    this.onNew?.()
    return true
  }

  /** Uploads `fields` numbers per slot, for the slots that changed. */
  send(
    data: Float32Array<ArrayBuffer> | Int32Array<ArrayBuffer>,
    slots: SlotSet,
    fields: number
  ): void {
    const { queue } = this.device
    const { list, count } = slots
    if (this.fit(data)) queue.writeBuffer(this.buffer, 0, data)
    else if (count > MOST_UPLOADS) {
      let first = list[0]!
      let last = first
      for (let at = 1; at < count; at++) {
        first = Math.min(first, list[at]!)
        last = Math.max(last, list[at]!)
      }
      queue.writeBuffer(
        this.buffer,
        first * fields * 4,
        data,
        first * fields,
        (last - first + 1) * fields
      )
    } else
      for (let at = 0; at < count; at++)
        queue.writeBuffer(this.buffer, list[at]! * fields * 4, data, list[at]! * fields, fields)
  }
}

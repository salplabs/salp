/** The antialias mode is immutable after getContext. Keep one drawing buffer
 * per mode and copy its completed pixels before the next view reuses it. */
const pool: ({ canvas: HTMLCanvasElement; users: number } | undefined)[] = []

export class SharedGlView {
  private copy?: CanvasRenderingContext2D
  private slot?: { canvas: HTMLCanvasElement; users: number }
  constructor(
    private readonly output: HTMLCanvasElement,
    private readonly aa: boolean
  ) {}

  get source() {
    return this.slot?.canvas ?? this.output
  }

  /** Called only after WebGPU has declined this canvas. */
  readonly acquire = () => {
    if (!this.slot) {
      const copy = this.output.getContext('2d')
      if (!copy) return this.output
      this.copy = copy
      const slot = (pool[+this.aa] ??= { canvas: document.createElement('canvas'), users: 0 })
      slot.users++
      this.slot = slot
    }
    return this.slot.canvas
  }

  begin() {
    if (!this.slot) return
    const { canvas } = this.slot
    if (canvas.width !== this.output.width) canvas.width = this.output.width
    if (canvas.height !== this.output.height) canvas.height = this.output.height
  }

  present() {
    if (!this.copy) return
    this.copy.globalCompositeOperation = 'copy'
    this.copy.drawImage(this.source, 0, 0)
  }

  dispose() {
    const slot = this.slot
    this.copy = this.slot = undefined
    if (slot && !--slot.users) {
      pool[+this.aa] = undefined
      slot.canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }
}

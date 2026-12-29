/**
 * Draws a view only when asked, and goes on by itself as long as `draw` says
 * that something still moves. A view at rest has no frame pending.
 *
 * `seconds` is the time since the frame before, 0 after a rest: nothing moved
 * meanwhile. A frame drawn by `now` instead of the display is `immediate`.
 */
export class FrameLoop {
  private id = 0
  private last = 0
  private disposed = false

  constructor(
    private readonly draw: (seconds: number, now: number, immediate: boolean) => boolean,
    /** The longest step in seconds, however long a frame was held up. */
    private readonly longest = 0.1
  ) {}

  readonly request = () => {
    if (!this.id && !this.disposed) this.id = requestAnimationFrame(this.frame)
  }

  /** Draws at once, as after resizing a canvas, which clears it. */
  now() {
    this.cancel()
    this.run(performance.now(), true)
  }

  /** Drops the pending frame, and with it the time since the last one. */
  rest() {
    this.cancel()
    this.last = 0
  }

  dispose() {
    this.rest()
    this.disposed = true
  }

  private readonly frame = (now: number) => {
    this.id = 0
    this.run(now, false)
  }

  private cancel() {
    if (this.id) cancelAnimationFrame(this.id)
    this.id = 0
  }

  private run(now: number, immediate: boolean) {
    if (this.disposed) return
    const seconds = this.last ? Math.min(this.longest, Math.max(0, (now - this.last) / 1000)) : 0
    const moving = this.draw(seconds, now, immediate) && !this.disposed
    this.last = moving ? now : 0
    if (moving) this.request()
  }
}

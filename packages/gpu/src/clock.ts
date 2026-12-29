/** Standalone engines keep the native display clock. */
interface Clock extends AnimationFrameProvider {
  /** Input, normal display, then discretionary work. Native clocks ignore the hint. */
  requestAnimationFrame(draw: FrameRequestCallback, lane?: -1 | 0 | 1): number
}
export let clock: Clock = globalThis

/** A synchronous redraw can be requested by another frame callback. */
export let finishFrame: (() => void) | undefined

export function setClock(provider: Clock, flush: () => void) {
  finishFrame = flush
  clock = provider
}

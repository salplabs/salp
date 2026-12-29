/** Standalone engines keep the native display clock. */
export let clock: AnimationFrameProvider = globalThis

/** A synchronous redraw can be requested by another frame callback. */
export let finishFrame: (() => void) | undefined

export function setClock(provider: AnimationFrameProvider, flush: () => void) {
  finishFrame = flush
  clock = provider
}

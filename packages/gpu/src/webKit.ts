/** @internal */
export const isWebKit = (): boolean =>
  /AppleWebKit/.test(navigator.userAgent) && !/Chrom/.test(navigator.userAgent)

/**
 * How many frames it takes until a canvas can no longer show an older one, or 0 where it never does.
 * A canvas takes turns with three buffers. When the GPU is late, WebKit shows one all the same, and
 * until they all were drawn to, that can be an empty one.
 */
export const BUFFERS = isWebKit() ? 3 : 0

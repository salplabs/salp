/** @internal */
export const isWebKit = (): boolean =>
  /AppleWebKit/.test(navigator.userAgent) && !/Chrom/.test(navigator.userAgent)

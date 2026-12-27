export function cloneImageData(data: ImageData): ImageData {
  const pixels = new Uint8ClampedArray(data.data)
  if (typeof ImageData !== 'undefined') {
    return new ImageData(pixels, data.width, data.height)
  }
  return { data: pixels, width: data.width, height: data.height } as ImageData
}

/**
 * Construct an `ImageData` from raw pixels, tolerating non-DOM environments
 * (tests, SSR). Shared shim — do not re-inline this `typeof ImageData` dance.
 */
export function makeImageData(width: number, height: number, data?: Uint8ClampedArray): ImageData {
  const pixels = data ?? new Uint8ClampedArray(width * height * 4)
  if (typeof ImageData !== 'undefined') {
    return new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, width, height)
  }
  return { data: pixels, width, height } as ImageData
}

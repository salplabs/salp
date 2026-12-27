import { makeImageData } from '@salpland/asset-source/imageData'

export function image(width: number, height: number, pixels: number[]) {
  return makeImageData(width, height, new Uint8ClampedArray(pixels))
}

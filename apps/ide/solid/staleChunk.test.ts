import { describe, expect, it } from 'vitest'
import { isStaleChunkError } from './staleChunk'

describe('isStaleChunkError', () => {
  it.each([
    new TypeError('Failed to fetch dynamically imported module: https://x/assets/a-1.js'),
    new TypeError('error loading dynamically imported module: https://x/assets/a-1.js'),
    new TypeError('Importing a module script failed.'),
    new TypeError("'text/html' is not a valid JavaScript MIME type."),
    new Error('Unable to preload CSS for /assets/a-1.css')
  ])('treats a chunk load failure as stale: $message', error => {
    expect(isStaleChunkError(error)).toBe(true)
  })

  it('leaves errors from code chained onto an import to their callers', () => {
    // A thumbnail encoder failing inside `import(codec).then(m => m.encode(image))`.
    expect(
      isStaleChunkError(
        new TypeError(
          "Failed to execute 'putImageData' on 'CanvasRenderingContext2D': parameter 1 is not of type 'ImageData'."
        )
      )
    ).toBe(false)
    expect(isStaleChunkError(undefined)).toBe(false)
  })
})

// One unsupported pipeline can be requested by every cell of a gallery.
let reported = false
export function reportFallback(error: unknown) {
  if (!reported) {
    reported = true
    console.warn('Pyrosome is using WebGL2 because WebGPU initialization failed.', error)
  }
  return null
}

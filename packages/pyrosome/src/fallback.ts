// One unsupported pipeline can be requested by every cell of a gallery.
let reported = false
/** Opens a view with WebGPU. Null when that is missing or fails, so that WebGL2 takes over. */
export async function tryGpu<T>(open: () => Promise<T | null>) {
  if (!navigator.gpu) return null
  try {
    return await open()
  } catch (error) {
    if (!reported) console.warn('Pyrosome uses WebGL2, because WebGPU did not start.', error)
    reported = true
    return null
  }
}

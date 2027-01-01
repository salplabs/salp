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

/** Turns the arithmetic that both backends share into WGSL. It uses scalar and vector
 * declarations only. */
export function wg(code: string) {
  return code
    .replace(/\b(float|bool|int|uint|vec[234]) (\w+)\s*=/g, 'var $2:$1=')
    .replace(/\bfloat\b/g, 'f32')
    .replace(/\bint\b/g, 'i32')
    .replace(/\buint\b/g, 'u32')
    .replace(/\b(vec[234])\b/g, '$1f')
}

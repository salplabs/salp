/**
 * How much all hidden studios of a window may hold together. Most of a studio is its canvas: 31 MB
 * for 1200 × 800 points on a high-resolution screen. Its elements take 2 to 6 MB, which is all that
 * a form or dialogue holds. A world adds 32 bytes for each block face, so 64 MB for two million. So
 * there is room for about six models or textures, or for a large world and three of them.
 */
const LIMIT = 256 * 1024 * 1024

/**
 * How many studios can be hidden at once. Nearly all have a WebGL context, and with more than 16 of
 * them in a window the browser stops the oldest ones, also those on the screen.
 */
const MOST = 8

/** The picture on the screen and the one that is drawn next. */
const CANVAS_PIXEL = 8
/** An estimate for an element with its styles, layout, listeners and the computations behind it. */
const ELEMENT = 4 * 1024

/** About how many bytes the elements of a view hold. */
export function viewBytes(view: HTMLElement) {
  let bytes = view.getElementsByTagName('*').length * ELEMENT
  for (const canvas of view.getElementsByTagName('canvas'))
    bytes += canvas.width * canvas.height * CANVAS_PIXEL
  return bytes
}

export type KeptStudios = ReturnType<typeof createKeptStudios>

/** The studios of a window that stay built while another tab shows. */
export function createKeptStudios(limit = LIMIT) {
  /** How to close each hidden studio, and its bytes. The one that showed last is at the end. */
  const hidden = new Map<() => void, number>()
  return {
    /**
     * Keeps a studio that holds `bytes` and was just hidden. Closes those that showed longest ago
     * while there are too many or all of them hold too much, and any that is too large on its own,
     * unless it is the only one. Returns what to call when the studio shows again or is gone.
     */
    hide(bytes: number, close: () => void) {
      hidden.set(close, bytes)
      if (hidden.size > 1) {
        let sum = 0
        let count = 0
        for (const [close, bytes] of [...hidden].reverse()) {
          if (bytes <= limit) {
            sum += bytes
            count++
          }
          if (bytes > limit || sum > limit || count > MOST) close()
        }
      }
      return () => void hidden.delete(close)
    }
  }
}

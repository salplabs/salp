/** Deterministic fixtures for the sprite tests and benches. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 0x100000000
  }
}

/**
 * RGBA bytes with transparent, translucent and opaque pixels, and runs of
 * fully transparent rows so some tiles stay empty.
 */
export function randomRgba(width: number, height: number, seed = 1): Uint8ClampedArray {
  const random = seededRandom(seed)
  const bytes = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    if (y % 40 >= 32) continue
    for (let x = 0; x < width; x++) {
      const roll = random()
      if (roll < 0.3) continue
      const index = (y * width + x) * 4
      bytes[index] = (random() * 256) | 0
      bytes[index + 1] = (random() * 256) | 0
      bytes[index + 2] = (random() * 256) | 0
      bytes[index + 3] = roll < 0.45 ? 1 + ((random() * 254) | 0) : 255
    }
  }
  return bytes
}

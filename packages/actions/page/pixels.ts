const MARK = [255, 77, 109, 255]

/** The new texture faded, with every pixel that isn't as before on top. */
export function changedPixels(before: Uint8ClampedArray, after: Uint8ClampedArray) {
  const out = new Uint8ClampedArray(after.length)
  let count = 0
  for (let at = 0; at < after.length; at += 4) {
    // The colour of an invisible pixel doesn't matter.
    const both = before[at + 3] || after[at + 3]
    const same = [0, 1, 2, 3].every(channel => before[at + channel] === after[at + channel])
    if (!both || same) {
      out.set([after[at]!, after[at + 1]!, after[at + 2]!, after[at + 3]! / 5], at)
    } else {
      out.set(MARK, at)
      count++
    }
  }
  return { out, count }
}

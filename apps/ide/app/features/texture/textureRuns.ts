// Skip eight identical RGBA pixels at once. The caller checks row bounds.
function sameEight(pixels: Uint32Array, i: number, pixel: number) {
  return (
    ((pixels[i]! ^ pixel) |
      (pixels[i + 1]! ^ pixel) |
      (pixels[i + 2]! ^ pixel) |
      (pixels[i + 3]! ^ pixel) |
      (pixels[i + 4]! ^ pixel) |
      (pixels[i + 5]! ^ pixel) |
      (pixels[i + 6]! ^ pixel) |
      (pixels[i + 7]! ^ pixel)) ===
    0
  )
}

// A stride coprime to power-of-two widths avoids sampling one column.
function hasChanges(words: Uint32Array, threshold: number) {
  const step = Math.ceil(words.length / 64) | 1
  let changes = 0
  for (let i = 1; i < words.length; i += step)
    if (words[i] !== words[i - 1] && ++changes > threshold) return true
  return false
}

/** Encode the true-color subset of the default TGA profile. As soon as
 * 255 colors, a non-gray sample and a non-5-bit component are proven,
 * the palette and packed formats are impossible. Leave those to the codec. */
export function tgaRuns(image: ImageData): Uint8Array | undefined {
  const { width, height, data } = image
  if (
    !width ||
    !height ||
    width > 65535 ||
    height > 65535 ||
    data.byteOffset % 4 ||
    data.byteLength !== width * height * 4
  )
    return
  const pixels = new Uint32Array(data.buffer, data.byteOffset, width * height)
  // Folding RGBA into 12 bits gives a lower bound on distinct colors.
  // Collisions can only send a true-color image to the general codec.
  const seen = new Uint32Array(128)
  let colors = 0,
    color = false,
    full = false,
    alpha = false
  // Check a short contiguous prefix, then sample across flat backgrounds.
  const step = Math.ceil(pixels.length / 4096) | 1
  for (let i = 0; i < pixels.length; i += i < 512 ? 1 : step) {
    const pixel = pixels[i]!
    const index = (pixel ^ (pixel >>> 12) ^ (pixel >>> 24)) & 4095
    const word = index >>> 5,
      mask = 1 << (index & 31)
    if (!(seen[word]! & mask)) {
      seen[word] = seen[word]! | mask
      colors++
    }
    color ||= data[i * 4] !== data[i * 4 + 1] || data[i * 4] !== data[i * 4 + 2]
    full ||= ((pixel ^ (pixel >>> 5)) & 0x07070707) !== 0
    alpha ||= data[4 * i + 3] !== 255
    if (colors >= 255 && color && full) break
  }
  if (colors < 255 || !color || !full) return
  if (!alpha)
    for (let i = 3; i < data.length; i += 4)
      if (data[i] !== 255) {
        alpha = true
        break
      }
  const stride = alpha ? 4 : 3
  // Every repeat saves at least three bytes, covering the extra headers
  // on either side. An all-raw image is the upper bound.
  const limit = 18 + pixels.length * stride + Math.ceil(pixels.length / 128)
  let out = new Uint8Array(hasChanges(pixels, 56) ? limit : Math.min(limit, 65536))
  const header = new DataView(out.buffer)
  out[2] = 10
  header.setUint16(12, width, true)
  header.setUint16(14, height, true)
  out[16] = stride * 8
  out[17] = alpha ? 8 : 0
  let pos = 18,
    raw = -1
  // Runs can cross scanlines. Read the source bottom-up and emit only
  // the first BGR(A) sample of each repeat packet.
  let start = (height - 1) * width,
    end = start + width,
    index = start
  while (start >= 0) {
    // Pack noisy spans directly into a raw packet. Leave the final pixel
    // of each scanline to the loop below for cross-row lookahead.
    if (index + 1 < end && pixels[index] !== pixels[index + 1] && pos + 513 <= out.length) {
      const used = raw < 0 || out[raw] === 127 ? 0 : out[raw]! + 1
      if (!used) raw = pos++
      const before = index
      const stop = Math.min(end - 1, index + 128 - used)
      do {
        const offset = index++ * 4
        out[pos++] = data[offset + 2]!
        out[pos++] = data[offset + 1]!
        out[pos++] = data[offset]!
        if (alpha) out[pos++] = data[offset + 3]!
      } while (index < stop && pixels[index] !== pixels[index + 1])
      out[raw] = used + index - before - 1
      continue
    }
    const sample = index,
      pixel = pixels[index]!
    let count = 0
    while (count < 120 && index + 8 < end && sameEight(pixels, index, pixel)) {
      count += 8
      index += 8
    }
    while (count < 128 && start >= 0 && pixels[index] === pixel) {
      count++
      if (++index === end) {
        end = start
        start -= width
        index = start
      }
    }
    if (out.length < limit && pos + stride + 1 > out.length) {
      const grown = new Uint8Array(Math.min(limit, out.length * 4))
      grown.set(out)
      out = grown
    }
    if (count > 1) {
      raw = -1
      out[pos++] = 127 + count
    } else if (raw >= 0 && out[raw]! < 127) out[raw] = out[raw]! + 1
    else {
      raw = pos
      out[pos++] = 0
    }
    const offset = sample * 4
    out[pos++] = data[offset + 2]!
    out[pos++] = data[offset + 1]!
    out[pos++] = data[offset]!
    if (alpha) out[pos++] = data[offset + 3]!
  }
  return pos === out.length ? out : out.slice(0, pos)
}

// Canonical DEFLATE lengths from the dynamic block in the existing PNG
// writer's output, in symbol order (0..285). Keeping that alphabet and the
// eight-byte grouping makes a run encode identically to the general codec.
const lengths =
  '2345566777888889999999aaaaaaaaabbbbbbbbbbbb' +
  'c'.repeat(171) +
  'bbbbbbbbbbabaaaaaaaaa999998988888777666543ccc99babbabbbbbbcbccccccccccc9'

function reverse(value: number, length: number) {
  let bits = 0
  for (let i = 0; i < length; i++) bits = bits * 2 + ((value >>> i) & 1)
  return bits
}

/** Lossless PNG Sub filtering makes adjacent equal pixels four zero bytes.
 * Skip them as packed words instead of allocating and filtering the full
 * image. A busy image goes to the existing general encoder. */
export function pngRuns(image: ImageData): Uint8Array | undefined {
  const { width, height, data } = image
  const count = width * height
  if (
    width % 2 ||
    width > 65535 ||
    width < 64 ||
    count < 65536 ||
    data.byteOffset % 4 ||
    data.byteLength !== count * 4
  )
    return
  const words = new Uint32Array(data.buffer, data.byteOffset, count)
  if (hasChanges(words, 8)) return
  // Bound scratch space even when a few sampled pairs miss dense detail.
  const output = new Uint8Array(1024 + Math.ceil(count / 8))
  const view = new DataView(output.buffer)
  output.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
  view.setUint32(16, width)
  view.setUint32(20, height)
  output.set([8, 6], 24)
  output.set([73, 68, 65, 84, 120, 1], 37)
  let pos = 43,
    bits = 0,
    used = 0
  function put(value: number, n: number) {
    bits |= value << used
    used += n
    while (used >= 8) {
      output[pos++] = bits
      bits >>>= 8
      used -= 8
    }
  }
  // One final dynamic block. The 16 code-length symbols each use four bits.
  put(5, 3)
  put(29, 5)
  put(0, 5)
  put(15, 4)
  put(0, 9)
  for (let i = 0; i < 16; i++) put(4, 3)
  const codes = new Uint16Array(286),
    sizes = new Uint8Array(286)
  for (let i = 0; i < 286; i++) {
    const n = parseInt(lengths[i]!, 16)
    sizes[i] = n
    put(reverse(n, 4), 4)
  }
  put(8, 4)
  let code = 0
  for (let n = 1; n <= 12; n++) {
    code *= 2
    for (let i = 0; i < 286; i++) if (sizes[i] === n) codes[i] = reverse(code++, n)
  }
  let a = 1,
    b = 0
  function symbol(index: number) {
    put(codes[index]!, sizes[index]!)
  }
  function literal(value: number) {
    a += value
    b += a
    symbol(value)
  }
  function zeros(n: number) {
    // Adler-32 over zero bytes leaves A unchanged and adds A to B per byte.
    b += a * n
    symbol(0)
    n--
    while (n >= 258) {
      put(codes[285]!, sizes[285]! + 1)
      n -= 258
    }
    if (n <= 4) put(0, n * 2)
    else {
      const length = n - 3
      const extra = Math.max(0, 29 - Math.clz32(length))
      symbol(257 + extra * 4 + (length >>> extra))
      put(length & ((1 << extra) - 1), extra + 1)
    }
  }
  const pair = new Uint8Array(8)
  for (let row = 0; row < count; row += width) {
    let previous = 0,
      pending = 0,
      tail = 1
    for (let i = row; i < row + width; i += 2) {
      if (!tail && i + 8 <= row + width && sameEight(words, i, previous)) {
        pending += 32
        i += 6
        continue
      }
      const first = words[i]!,
        second = words[i + 1]!
      if (!tail && first === previous && second === previous) {
        pending += 8
        continue
      }
      if (pos + 32 >= output.length) return
      const offset = 4 * i
      // Each group starts with the filter byte or the previous alpha delta.
      pair[0] = tail
      let changed = tail
      for (let j = 0; j < 7; j++) {
        pair[j + 1] = data[offset + j]! - (i === row && j < 4 ? 0 : data[offset + j - 4]!)
        changed |= pair[j + 1]!
      }
      tail = (data[offset + 7]! - data[offset + 3]!) & 255
      previous = second
      if (!changed) {
        pending += 8
        continue
      }
      let left = 0,
        right = 8
      if (pending) {
        while (!pair[left]) left++
        zeros(pending + left)
      }
      while (!pair[right - 1]) right--
      for (let j = left; j < right; j++) literal(pair[j]!)
      pending = 8 - right
    }
    if (pending) zeros(pending)
    literal(tail)
    if (pos + 32 >= output.length) return
    a %= 65521
    b %= 65521
  }
  symbol(256)
  if (used) put(0, 8 - used)
  view.setUint32(pos, b * 65536 + a)
  pos += 4
  view.setUint32(33, pos - 41)
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let crc = i
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    table[i] = crc
  }
  function checksum(start: number, end: number) {
    let crc = -1
    for (let i = start; i < end; i++) crc = (crc >>> 8) ^ table[(crc ^ output[i]!) & 255]!
    view.setUint32(end, ~crc)
  }
  checksum(12, 29)
  checksum(37, pos)
  output.set([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130], pos + 4)
  return output.slice(0, pos + 16)
}

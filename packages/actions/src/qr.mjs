/** QR codes of short ASCII links, made here so that no service learns the link. */

/** Error correction codewords per block and blocks, at level M, by version. */
const ECC = [
  10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28
]
const BLOCKS = [
  1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21
]
/** Version 25 fits 997 bytes, including percent-encoded GitHub release filenames. */
export const MAX_VERSION = ECC.length

const EXP = new Uint8Array(255)
const LOG = new Uint8Array(256)
for (let value = 1, power = 0; power < 255; power++) {
  EXP[power] = value
  LOG[value] = power
  value = (value << 1) ^ (value & 0x80 ? 0x11d : 0)
}
const multiply = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0)

/** Where alignment patterns are centered, along each axis. */
function alignments(version) {
  if (version === 1) return []
  const count = Math.floor(version / 7) + 2
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2
  const last = version * 4 + 10
  return [6, ...Array.from({ length: count - 1 }, (_, i) => last - (count - 2 - i) * step)]
}

function codewords(version) {
  let modules = (16 * version + 128) * version + 64
  if (version >= 2) {
    const count = Math.floor(version / 7) + 2
    modules -= (25 * count - 10) * count - 55
    if (version >= 7) modules -= 36
  }
  return modules >> 3
}

function remainder(data, degree) {
  const divisor = new Uint8Array(degree)
  divisor[degree - 1] = 1
  for (let i = 0; i < degree; i++)
    for (let j = 0; j < degree; j++)
      divisor[j] = multiply(divisor[j], EXP[i]) ^ (j + 1 < degree ? divisor[j + 1] : 0)
  const result = new Uint8Array(degree)
  for (const byte of data) {
    const factor = byte ^ result[0]
    result.copyWithin(0, 1)
    result[degree - 1] = 0
    for (let i = 0; i < degree; i++) result[i] ^= multiply(divisor[i], factor)
  }
  return result
}

function encode(text) {
  const bytes = new TextEncoder().encode(text)
  for (let version = 1; version <= MAX_VERSION; version++) {
    const blocks = BLOCKS[version - 1]
    const degree = ECC[version - 1]
    const total = codewords(version)
    const capacity = total - blocks * degree
    const lengthBits = version < 10 ? 8 : 16
    if (4 + lengthBits + bytes.length * 8 > capacity * 8) continue
    const bits = []
    const push = (value, length) => {
      for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
    }
    push(4, 4)
    push(bytes.length, lengthBits)
    for (const byte of bytes) push(byte, 8)
    push(0, Math.min(4, capacity * 8 - bits.length))
    push(0, (8 - (bits.length % 8)) % 8)
    const data = []
    for (let i = 0; i < bits.length; i += 8)
      data.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0))
    for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad)

    const short = Math.floor(capacity / blocks)
    const longFrom = blocks - (capacity % blocks)
    const parts = []
    for (let block = 0, at = 0; block < blocks; block++) {
      const part = data.slice(at, (at += short + (block >= longFrom ? 1 : 0)))
      parts.push({ part, ecc: remainder(part, degree) })
    }
    const result = []
    for (let i = 0; i <= short; i++)
      for (const { part } of parts) if (i < part.length) result.push(part[i])
    for (let i = 0; i < degree; i++) for (const { ecc } of parts) result.push(ecc[i])
    return { version, data: result }
  }
  throw new Error('The link is too long for a QR code')
}

const MASKS = [
  (x, y) => (x + y) % 2,
  (_, y) => y % 2,
  x => x % 3,
  (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
  (x, y) => ((x * y) % 2) + ((x * y) % 3),
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2
]

function penalty(modules) {
  const size = modules.length
  let result = 0
  let dark = 0
  for (const at of [(a, b) => modules[a][b], (a, b) => modules[b][a]])
    for (let a = 0; a < size; a++) {
      let run = 1
      for (let b = 0; b < size; b++) {
        if (b && at(a, b) === at(a, b - 1)) {
          run++
          if (run === 5) result += 3
          else if (run > 5) result++
        } else run = 1
        // What a scanner could take for a corner: 1011101 beside four light modules.
        if (b + 7 <= size && [1, 0, 1, 1, 1, 0, 1].every((dark, i) => at(a, b + i) === !!dark)) {
          const light = from =>
            [0, 1, 2, 3].every(i => from + i < 0 || from + i >= size || !at(a, from + i))
          if (light(b - 4)) result += 40
          if (light(b + 7)) result += 40
        }
      }
    }
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const color = modules[y][x]
      if (color) dark++
      if (
        x &&
        y &&
        color === modules[y][x - 1] &&
        color === modules[y - 1][x] &&
        color === modules[y - 1][x - 1]
      )
        result += 3
    }
  return result + Math.floor(Math.abs(dark / size / size - 0.5) * 20) * 10
}

/** The code's modules by row; `true` is dark. */
export function qrModules(text) {
  const { version, data } = encode(text)
  const size = version * 4 + 17
  const grid = () => Array.from({ length: size }, () => Array(size).fill(false))
  const base = grid()
  const fixed = grid()
  const set = (modules, x, y, dark) => {
    modules[y][x] = dark
    fixed[y][x] = true
  }
  for (let i = 0; i < size; i++) {
    set(base, 6, i, i % 2 === 0)
    set(base, i, 6, i % 2 === 0)
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4]
  ])
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const [x, y] = [cx + dx, cy + dy]
        const ring = Math.max(Math.abs(dx), Math.abs(dy))
        if (x >= 0 && x < size && y >= 0 && y < size) set(base, x, y, ring !== 2 && ring !== 4)
      }
  const centers = alignments(version)
  const last = centers.length - 1
  centers.forEach((cx, i) =>
    centers.forEach((cy, j) => {
      if ((!i && !j) || (!i && j === last) || (i === last && !j)) return
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++)
          set(base, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
    })
  )
  if (version >= 7) {
    let rest = version
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25)
    const bits = (version << 12) | rest
    for (let i = 0; i < 18; i++) {
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)]
      set(base, a, b, ((bits >>> i) & 1) === 1)
      set(base, b, a, ((bits >>> i) & 1) === 1)
    }
  }
  const format = (modules, mask) => {
    // Level M is 00, so the data is the mask alone.
    let rest = mask
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537)
    const bits = ((mask << 10) | rest) ^ 0x5412
    const bit = i => ((bits >>> i) & 1) === 1
    for (let i = 0; i <= 5; i++) set(modules, 8, i, bit(i))
    set(modules, 8, 7, bit(6))
    set(modules, 8, 8, bit(7))
    set(modules, 7, 8, bit(8))
    for (let i = 9; i < 15; i++) set(modules, 14 - i, 8, bit(i))
    for (let i = 0; i < 8; i++) set(modules, size - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i++) set(modules, 8, size - 15 + i, bit(i))
    set(modules, 8, size - 8, true)
  }
  format(base, 0)
  let bit = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++)
      for (const x of [right, right - 1]) {
        const y = (right + 1) & 2 ? step : size - 1 - step
        if (fixed[y][x] || bit >= data.length * 8) continue
        base[y][x] = ((data[bit >> 3] >>> (7 - (bit & 7))) & 1) === 1
        bit++
      }
  }
  let best
  MASKS.forEach((flip, mask) => {
    const modules = base.map((row, y) =>
      row.map((dark, x) => (fixed[y][x] ? dark : dark !== (flip(x, y) === 0)))
    )
    format(modules, mask)
    const score = penalty(modules)
    if (!best || score < best.score) best = { score, modules }
  })
  return best.modules
}

/** An SVG with the light border that scanners need. */
export function qrSvg(text) {
  const modules = qrModules(text)
  const size = modules.length + 8
  const path = modules
    .flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x + 4} ${y + 4}h1v1h-1z`] : [])))
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path d="${path}"/></svg>`
}

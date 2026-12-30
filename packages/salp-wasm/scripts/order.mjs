/** Put WASM functions that share code next to each other.
 *
 * gzip only finds repeats within 32 KB, and the copies rustc makes of one
 * generic function end up megabytes apart. This chooses an order and writes it
 * down as function names; `wasm-opt --reorder-functions-by-name` then moves the
 * functions and rewrites every index. A poor order costs bytes, never
 * correctness. */

/** Changes whenever the chosen order can. */
export const ORDER = 1

/** Masked bytes that make one shingle, the unit two functions can share. */
const SHINGLE = 8
/** Every how many shingles, picked by hash, are compared. */
const SAMPLE = 2
/** Rounds of swaps per split. */
const ROUNDS = 30
/** Splitting groups that fit well inside gzip's window gains nothing. */
const LEAF = 24
const PRIME = 0x01000193

function varint(bytes, at) {
  let value = 0
  for (let shift = 1; ; shift *= 128) {
    const byte = bytes[at++]
    value += (byte & 127) * shift
    if (byte < 128) return [value, at]
  }
}

function skip(bytes, at, count = 1) {
  while (count--) while (bytes[at++] & 128);
  return at
}

function encoded(value) {
  const out = []
  for (; value > 127; value >>>= 7) out.push((value & 127) | 128)
  out.push(value)
  return out
}

function* sections(bytes) {
  for (let at = 8; at < bytes.length;) {
    const [size, body] = varint(bytes, at + 1)
    yield { id: bytes[at], body, end: body + size }
    at = body + size
  }
}

/** How many of a module's imports are functions; they take the first indices. */
function importedFunctions(bytes, at) {
  let functions = 0
  let count
  ;[count, at] = varint(bytes, at)
  const limits = from => skip(bytes, from + 1, bytes[from] & 1 ? 2 : 1)
  while (count--) {
    for (let name = 0; name < 2; name++) {
      const [length, text] = varint(bytes, at)
      at = text + length
    }
    const kind = bytes[at++]
    if (kind === 0) functions++
    if (kind === 0) at = skip(bytes, at)
    else if (kind === 1) at = limits(at + 1)
    else if (kind === 2) at = limits(at)
    else if (kind === 3) at += 2
    else throw new Error(`Unknown WASM import kind ${kind}`)
  }
  return functions
}

/** Copy a function's code to `out` without indices, offsets and constants, in
 * which copies of one generic function differ. Returns the bytes written. */
export function maskCode(bytes, at, end, out) {
  let size = 0
  let count
  ;[count, at] = varint(bytes, at)
  while (count--) {
    at = skip(bytes, at)
    out[size++] = bytes[at++]
  }
  while (at < end) {
    const op = bytes[at++]
    out[size++] = op
    if (op >= 0x45 && op <= 0xc4) continue // Numeric instructions have no operands.
    if (op === 0x0c || op === 0x0d) {
      out[size++] = bytes[at]
      at = skip(bytes, at)
    } else if (op === 0x0e) {
      ;[count, at] = varint(bytes, at)
      out[size++] = count
      at = skip(bytes, at, count + 1)
    } else if (op === 0x1c) {
      ;[count, at] = varint(bytes, at)
      at = skip(bytes, at, count)
    } else if (op === 0xfc) {
      ;[count, at] = varint(bytes, at)
      out[size++] = count
      // Conversions have none, `memory.copy` and the like two, the rest one.
      if (count > 7) at = skip(bytes, at, [8, 10, 12, 14].includes(count) ? 2 : 1)
    } else if (
      (op >= 0x02 && op <= 0x04) || // block, loop, if
      op === 0x10 || // call
      (op >= 0x20 && op <= 0x26) || // locals, globals, tables
      (op >= 0x3f && op <= 0x42) || // memory.size, memory.grow, integer constants
      op === 0xd0 || // ref.null
      op === 0xd2 // ref.func
    )
      at = skip(bytes, at)
    else if (op === 0x11 || (op >= 0x28 && op <= 0x3e)) at = skip(bytes, at, 2)
    else if (op === 0x43) at += 4
    else if (op === 0x44) at += 8
    else if (![0x00, 0x01, 0x05, 0x0b, 0x0f, 0x1a, 0x1b, 0xd1].includes(op))
      throw new Error(`Unknown WASM instruction 0x${op.toString(16)}`)
  }
  return size
}

/** The shingles functions share, as dense ids: function `f` has
 * `ids[first[f]..first[f + 1]]`. `least` is each function's smallest hash. */
function shingles(bytes, bodies) {
  const longest = bodies.reduce((most, [at, end]) => Math.max(most, end - at), 0)
  const masked = new Uint8Array(longest)
  const least = new Uint32Array(bodies.length)
  const sets = []
  const uses = new Map()
  let leaving = 1
  for (let i = 1; i < SHINGLE; i++) leaving = Math.imul(leaving, PRIME)
  bodies.forEach(([at, end], f) => {
    const size = maskCode(bytes, at, end, masked)
    const set = new Set()
    let rolling = 0
    let smallest = 0xffffffff
    for (let i = 0; i < size; i++) {
      if (i >= SHINGLE) rolling -= Math.imul(masked[i - SHINGLE] + 1, leaving)
      rolling = (Math.imul(rolling, PRIME) + masked[i] + 1) | 0
      if (i < SHINGLE - 1 && i < size - 1) continue
      let hash = Math.imul(rolling ^ (rolling >>> 15), 0x9e3779b1)
      hash = (hash ^ (hash >>> 13)) >>> 0
      if (hash < smallest) smallest = hash
      if (hash % SAMPLE === 0) set.add(hash)
    }
    if (!set.size) set.add(smallest)
    least[f] = smallest
    sets.push(set)
    for (const hash of set) uses.set(hash, (uses.get(hash) ?? 0) + 1)
  })
  const first = new Uint32Array(bodies.length + 1)
  const dense = new Map()
  const ids = []
  sets.forEach((set, f) => {
    for (const hash of set) {
      const count = uses.get(hash)
      if (count < 2 || count > bodies.length / 2) continue // Tells no functions apart.
      if (!dense.has(hash)) dense.set(hash, dense.size)
      ids.push(dense.get(hash))
    }
    first[f + 1] = ids.length
  })
  return { first, ids: Uint32Array.from(ids), count: dense.size, least }
}

/** Order functions by balanced partitioning: split them in two halves, swap
 * pairs while that gathers shared shingles on one side, then split each half. */
export function similarOrder(bytes, bodies) {
  const { first, ids, count, least } = shingles(bytes, bodies)
  const order = Uint32Array.from(bodies, (_, f) => f).sort((a, b) => least[a] - least[b] || a - b)
  const log = Float32Array.from({ length: bodies.length + 2 }, (_, n) => Math.log2(n || 1))
  const gathered = (left, right) => left * log[left + 1] + right * log[right + 1]
  // By shingle: the functions with it on each side, and what moving one gains.
  const left = new Int32Array(count)
  const right = new Int32Array(count)
  const toRight = new Float32Array(count)
  const toLeft = new Float32Array(count)
  const known = new Int32Array(count)
  const gain = new Float32Array(bodies.length)
  let round = 0
  const move = (f, from, to) => {
    for (let i = first[f]; i < first[f + 1]; i++) {
      from[ids[i]]--
      to[ids[i]]++
    }
  }
  const pending = [[0, bodies.length]]
  while (pending.length) {
    const [start, end] = pending.pop()
    if (end - start <= LEAF) continue
    const middle = (start + end) >>> 1
    for (let at = start; at < end; at++) {
      const side = at < middle ? left : right
      for (let i = first[order[at]]; i < first[order[at] + 1]; i++) side[ids[i]]++
    }
    for (let swaps = 1, rounds = ROUNDS; swaps && rounds--;) {
      round++
      for (let at = start; at < end; at++) {
        const f = order[at]
        const gains = at < middle ? toRight : toLeft
        let sum = 0
        for (let i = first[f]; i < first[f + 1]; i++) {
          const id = ids[i]
          if (known[id] !== round) {
            known[id] = round
            const [l, r] = [left[id], right[id]]
            const now = gathered(l, r)
            toRight[id] = l ? gathered(l - 1, r + 1) - now : 0
            toLeft[id] = r ? gathered(l + 1, r - 1) - now : 0
          }
          sum += gains[id]
        }
        gain[f] = sum
      }
      const best = (a, b) => gain[b] - gain[a]
      const [a, b] = [order.subarray(start, middle), order.subarray(middle, end)]
      a.sort(best)
      b.sort(best)
      for (swaps = 0; swaps < a.length; swaps++) {
        const [x, y] = [a[swaps], b[swaps]]
        if (gain[x] + gain[y] <= 1e-3) break
        a[swaps] = y
        b[swaps] = x
        move(x, left, right)
        move(y, right, left)
      }
    }
    for (let at = start; at < end; at++)
      for (let i = first[order[at]]; i < first[order[at] + 1]; i++) left[ids[i]] = right[ids[i]] = 0
    pending.push([middle, end], [start, middle])
  }
  return order
}

/** `bytes` with a name section that sorts its functions by similarity. */
export function nameBySimilarity(bytes) {
  let imports = 0
  const bodies = []
  for (const { id, body } of sections(bytes)) {
    if (id === 2) imports = importedFunctions(bytes, body)
    if (id !== 10) continue
    let [count, at] = varint(bytes, body)
    while (count--) {
      const [size, code] = varint(bytes, at)
      at = code + size
      bodies.push([code, at])
    }
  }
  const rank = new Uint32Array(bodies.length)
  similarOrder(bytes, bodies).forEach((f, place) => (rank[f] = place))
  const names = encoded(bodies.length)
  rank.forEach((place, f) => {
    const name = Buffer.from(place.toString(36).padStart(6, '0'))
    names.push(...encoded(imports + f), name.length, ...name)
  })
  const section = Buffer.from([4, ...Buffer.from('name'), 1, ...encoded(names.length)])
  return Buffer.concat([
    bytes,
    Buffer.from([0, ...encoded(section.length + names.length)]),
    section,
    Buffer.from(names)
  ])
}

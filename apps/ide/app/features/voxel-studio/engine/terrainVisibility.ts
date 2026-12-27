/**
 * Occlusion culling over a grid of render sections, after Tommaso Checchi's
 * "advanced cave culling": a breadth-first walk from the camera's section
 * enters a neighbor only through faces the current section connects (its
 * `visibility` mask, `salp_world::section_visibility`), never turns back
 * towards the camera, and stops at the view frustum. Solid ground then hides
 * the sections behind it without drawing them.
 *
 * Faces use the mesher's direction order: west, east, down, up, north, south.
 */

/** Every face pair: empty and unknown sections. */
export const ALL_FACES_CONNECTED = (1 << 15) - 1

const OFFSETS = [
  [-1, 0, 0],
  [1, 0, 0],
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1]
] as const

/** Bit of an unordered pair of distinct faces, as Rust's `face_pair_bit`. */
export function facePairBit(a: number, b: number): number {
  const low = Math.min(a, b)
  const high = Math.max(a, b)
  return (low * (11 - low)) / 2 + high - low - 1
}

/** `PAIR_BITS[a * 6 + b]`: the mask bit joining faces `a` and `b`. */
const PAIR_BITS = Uint16Array.from({ length: 36 }, (_, index) => {
  const a = Math.floor(index / 6)
  const b = index % 6
  return a === b ? 0 : 1 << facePairBit(a, b)
})

export type SectionGrid = {
  /** Grid minimum in section coordinates (region X, section Y, region Z). */
  min: [number, number, number]
  size: [number, number, number]
  /** Per cell: a section id, or -1 for unknown (treated as open air). */
  cells: Int32Array
}

/** Dense grid over `sections`; `coords(id)` returns `[x, y, z]` or null. */
export function buildSectionGrid(
  ids: readonly number[],
  coords: (id: number) => readonly [number, number, number] | null
): SectionGrid | null {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity
  for (const id of ids) {
    const at = coords(id)
    if (!at) continue
    minX = Math.min(minX, at[0])
    minY = Math.min(minY, at[1])
    minZ = Math.min(minZ, at[2])
    maxX = Math.max(maxX, at[0])
    maxY = Math.max(maxY, at[1])
    maxZ = Math.max(maxZ, at[2])
  }
  if (minX === Infinity) return null
  // One cell of margin lets the walk step around the outermost sections.
  const min: [number, number, number] = [minX - 1, minY - 1, minZ - 1]
  const size: [number, number, number] = [maxX - minX + 3, maxY - minY + 3, maxZ - minZ + 3]
  const cells = new Int32Array(size[0] * size[1] * size[2]).fill(-1)
  for (const id of ids) {
    const at = coords(id)
    if (!at) continue
    cells[((at[0] - min[0]) * size[1] + (at[1] - min[1])) * size[2] + (at[2] - min[2])] = id
  }
  return { min, size, cells }
}

/**
 * Sections reachable from `start` (grid-relative section coordinates).
 * `visible(id)` receives every reached section once, nearest first;
 * `inFrustum(x, y, z)` tests a section by absolute coordinates;
 * `visibility(id)` returns a section's face-pair mask.
 */
export function walkVisibleSections(
  grid: SectionGrid,
  start: readonly [number, number, number],
  visibility: (id: number) => number,
  inFrustum: (x: number, y: number, z: number) => boolean,
  visible: (id: number) => void,
  scratch: { visited: Uint8Array; queue: Int32Array }
): void {
  const [sx, sy, sz] = grid.size
  const total = sx * sy * sz
  if (scratch.visited.length < total) scratch.visited = new Uint8Array(total)
  else scratch.visited.fill(0, 0, total)
  const { visited, queue } = scratch
  const x0 = start[0] - grid.min[0]
  const y0 = start[1] - grid.min[1]
  const z0 = start[2] - grid.min[2]
  const queueOf = (cells: number) => cells * 6 * 3
  if (queue.length < queueOf(total)) scratch.queue = new Int32Array(queueOf(total))
  const entries = scratch.queue
  let head = 0
  let tail = 0
  if (x0 < 0 || y0 < 0 || z0 < 0 || x0 >= sx || y0 >= sy || z0 >= sz) {
    // Camera lies outside the loaded section grid (most commonly flying above
    // the terrain). Seed every frustum cell on the camera-facing open-air
    // margin shells, nearest first, so solid ground still occludes underground
    // sections and draws stay front-to-back.
    const seeds: Array<[number, number]> = []
    const addSeed = (x: number, y: number, z: number) => {
      const cell = (x * sy + y) * sz + z
      if (visited[cell] !== 0) return
      if (!inFrustum(x + grid.min[0], y + grid.min[1], z + grid.min[2])) {
        visited[cell] = 0x80
        return
      }
      visited[cell] = 0x3f
      const dx = x - x0
      const dy = y - y0
      const dz = z - z0
      seeds.push([cell, dx * dx + dy * dy + dz * dz])
    }
    if (y0 >= sy) {
      for (let x = 0; x < sx; x++) for (let z = 0; z < sz; z++) addSeed(x, sy - 1, z)
    } else if (y0 < 0) {
      for (let x = 0; x < sx; x++) for (let z = 0; z < sz; z++) addSeed(x, 0, z)
    }
    if (x0 >= sx) {
      for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) addSeed(sx - 1, y, z)
    } else if (x0 < 0) {
      for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) addSeed(0, y, z)
    }
    if (z0 >= sz) {
      for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) addSeed(x, y, sz - 1)
    } else if (z0 < 0) {
      for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) addSeed(x, y, 0)
    }
    if (seeds.length === 0) {
      // Degenerate frustum missing every facing shell cell: fall back to a
      // nearest-first frustum scan over populated cells.
      const fallback: Array<[number, number]> = []
      for (let cell = 0; cell < total; cell++) {
        const id = grid.cells[cell]!
        if (id < 0) continue
        const z = cell % sz
        const y = Math.floor(cell / sz) % sy
        const x = Math.floor(cell / (sz * sy))
        if (!inFrustum(x + grid.min[0], y + grid.min[1], z + grid.min[2])) continue
        const dx = x - x0
        const dy = y - y0
        const dz = z - z0
        fallback.push([id, dx * dx + dy * dy + dz * dz])
      }
      fallback.sort((a, b) => a[1] - b[1])
      for (const [id] of fallback) visible(id)
      return
    }
    seeds.sort((a, b) => a[1] - b[1])
    // Disallow stepping back toward the outside camera along each axis it lies
    // beyond, while allowing full lateral spread across the boundary face.
    const initialTaken =
      (x0 >= sx ? 1 << 0 : x0 < 0 ? 1 << 1 : 0) |
      (y0 >= sy ? 1 << 2 : y0 < 0 ? 1 << 3 : 0) |
      (z0 >= sz ? 1 << 4 : z0 < 0 ? 1 << 5 : 0)
    for (const [cell] of seeds) {
      entries[tail++] = cell
      entries[tail++] = 6
      entries[tail++] = initialTaken
    }
  } else {
    // Queue entries: cell, entry face (6 for the start), directions taken.
    // `visited` holds the entry faces already walked per cell (bit 7: outside
    // the frustum), so a cell first reached through a face that hides the rest
    // is walked again when another path enters it through an open face.
    const startCell = (x0 * sy + y0) * sz + z0
    visited[startCell] = 0x3f
    entries[tail++] = startCell
    entries[tail++] = 6
    entries[tail++] = 0
    const startId = grid.cells[startCell]!
    if (startId >= 0) visible(startId)
  }
  while (head < tail) {
    const cell = entries[head++]!
    const from = entries[head++]!
    const taken = entries[head++]!
    const id = grid.cells[cell]!
    const mask = id >= 0 ? visibility(id) : ALL_FACES_CONNECTED
    const z = cell % sz
    const y = Math.floor(cell / sz) % sy
    const x = Math.floor(cell / (sz * sy))
    for (let face = 0; face < 6; face++) {
      // Never step back towards the camera.
      if (taken & (1 << (face ^ 1))) continue
      if (from !== 6 && (mask & PAIR_BITS[from * 6 + face]!) === 0) continue
      const offset = OFFSETS[face]!
      const nx = x + offset[0]
      const ny = y + offset[1]
      const nz = z + offset[2]
      if (nx < 0 || ny < 0 || nz < 0 || nx >= sx || ny >= sy || nz >= sz) continue
      const next = (nx * sy + ny) * sz + nz
      const entry = face ^ 1
      const seen = visited[next]!
      if (seen & (0x80 | (1 << entry))) continue
      const nextId = grid.cells[next]!
      if (seen === 0) {
        if (!inFrustum(nx + grid.min[0], ny + grid.min[1], nz + grid.min[2])) {
          visited[next] = 0x80
          continue
        }
        if (nextId >= 0) visible(nextId)
      }
      // Open-air and all-connected cells expose every face on first visit;
      // mark all entry faces visited so they are queued once instead of 6×.
      const nextMask = nextId >= 0 ? visibility(nextId) : ALL_FACES_CONNECTED
      visited[next] = nextMask === ALL_FACES_CONNECTED ? 0x3f : seen | (1 << entry)
      entries[tail++] = next
      entries[tail++] = entry
      entries[tail++] = taken | (1 << face)
    }
  }
}

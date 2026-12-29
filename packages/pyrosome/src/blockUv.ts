/**
 * The one texture projection of block faces in the browser, mirroring the
 * native mesher's `project_uv` (`crates/bedrock_formats/src/voxel_mesh.rs`)
 * and tested against the fixture Rust checks in. Placed meshes (CPU and the
 * terrain shader), box icons and face orientation all derive from it.
 */
type UvFace = 'west' | 'east' | 'down' | 'up' | 'north' | 'south'
type Axes = { u: readonly [number, number, number]; v: readonly [number, number, number] }

/** Packed voxel face indices, as Rust's `FaceDirection`. */
export const UV_FACES: readonly UvFace[] = ['west', 'east', 'down', 'up', 'north', 'south']

/** Each face's texture axes: u and v as coefficients of x, y and z. */
export const UV_AXES: Readonly<Record<UvFace, Axes>> = {
  west: { u: [0, 0, 1], v: [0, 1, 0] },
  east: { u: [0, 0, -1], v: [0, 1, 0] },
  down: { u: [1, 0, 0], v: [0, 0, 1] },
  up: { u: [1, 0, 0], v: [0, 0, -1] },
  north: { u: [-1, 0, 0], v: [0, 1, 0] },
  south: { u: [1, 0, 0], v: [0, 1, 0] }
}

// `0 +` keeps zero positive, unlike a product with -1.
const along = (axis: readonly number[], p: readonly number[]) =>
  0 + axis[0]! * p[0]! + axis[1]! * p[1]! + axis[2]! * p[2]!

/** Texture coordinates of a position on a face, in the units of the position. */
export function projectUv(face: UvFace, p: readonly [number, number, number]): [number, number] {
  const axes = UV_AXES[face]
  return [along(axes.u, p), along(axes.v, p)]
}

/** The terrain shader's `faceUv(int face, vec3 p)`, generated from the same table. */
export function glslFaceUv(wgsl = false): string {
  const term = (axis: readonly number[]) => {
    const i = axis.findIndex(Boolean)
    return (axis[i]! < 0 ? '-' : '') + 'p.' + 'xyz'[i]
  }
  const lines = UV_FACES.map((face, index) => {
    const { u, v } = UV_AXES[face]
    if (wgsl) return `if(face==${index}){return vec2f(${term(u)},${term(v)});}`
    return `        if (face == ${index}) return vec2(${term(u)}, ${term(v)});`
  })
  return [
    wgsl ? 'fn faceUv(face:i32,p:vec3f)->vec2f{' : '      vec2 faceUv(int face, vec3 p) {',
    ...lines,
    wgsl ? 'return p.xy;' : '        return vec2(p.x, p.y);',
    '      }'
  ].join('\n')
}

const direction = (axis: readonly number[]): UvFace => {
  const i = axis.findIndex(Boolean)
  return UV_FACES[2 * i + Number(axis[i]! > 0)]!
}

/** Where the top (v increasing) and right (u increasing) of a face's texture point. */
export function textureFrame(face: UvFace): { up: UvFace; right: UvFace } {
  return { up: direction(UV_AXES[face].v), right: direction(UV_AXES[face].u) }
}

/** `[minX, minY, minZ, maxX, maxY, maxZ]` in block sixteenths. */
type UvBox = readonly [number, number, number, number, number, number]

/**
 * A box face's texture rectangle in texels (Bedrock per-face `uv` and
 * `uv_size`), projected from the block position like a placed block's.
 * Up and down rectangles run backwards because the geometry compiler maps
 * them reversed.
 */
export function boxFaceUv(
  face: UvFace,
  box: UvBox
): { uv: [number, number]; uv_size: [number, number] } {
  // Every face basis is a signed axis permutation, so the two ends of
  // a body diagonal already span both UV intervals.
  const [a, b] = projectUv(face, [box[0], box[1], box[2]])
  const [c, d] = projectUv(face, [box[3], box[4], box[5]])
  const u0 = Math.min(a, c),
    u1 = Math.max(a, c),
    v0 = Math.min(b, d),
    v1 = Math.max(b, d)
  // Texture rows run down from the top: row = 16 - v, wrapped into the block.
  const start = u0 < 0 ? u0 + 16 : u0
  const row = 16 - v1 >= 16 ? -v1 : 16 - v1
  const size: [number, number] = [u1 - u0, v1 - v0]
  return face === 'up' || face === 'down'
    ? { uv: [start + size[0], row + size[1]], uv_size: [-size[0], -size[1]] }
    : { uv: [start, row], uv_size: size }
}

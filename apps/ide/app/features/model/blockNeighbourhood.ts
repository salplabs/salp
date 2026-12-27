/**
 * A block among neighbours: which neighbour fills the 3×3×3 stage around it,
 * and the faces its block culling rules hide against that neighbour. Every
 * direction holds the same neighbour, so a rule culls its face when the
 * neighbour is full and opaque (`default`), or the block itself (`same_*`).
 */
import type { GeometryEntry } from '@salpland/editor-model'

export type NeighbourKind = 'none' | 'self' | 'stone' | 'glass'

export const NEIGHBOURS: readonly { id: NeighbourKind; label: string }[] = [
  { id: 'none', label: 'Alone' },
  { id: 'self', label: 'Itself' },
  { id: 'stone', label: 'Stone' },
  { id: 'glass', label: 'Glass' }
]

/** Vanilla neighbours: their texture and how they draw and cull. */
export const VANILLA_NEIGHBOURS: Record<
  'stone' | 'glass',
  { texture: string; material: string; opaque: boolean }
> = {
  stone: { texture: 'textures/blocks/stone', material: 'entity', opaque: true },
  glass: { texture: 'textures/blocks/glass', material: 'entity_alphatest', opaque: false }
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export type CullingRule = {
  bone: string
  cube: number | null
  face: string | null
  direction: string
  condition: string
}

/** The rules of a `minecraft:block_culling_rules` document. */
export function cullingRules(document: unknown): CullingRule[] {
  const root = isObject(document) ? document['minecraft:block_culling_rules'] : null
  const rules = isObject(root) && Array.isArray(root.rules) ? root.rules : []
  return rules.flatMap(rule => {
    if (!isObject(rule) || !isObject(rule.geometry_part)) return []
    const part = rule.geometry_part
    if (typeof part.bone !== 'string') return []
    const face = typeof part.face === 'string' ? part.face : null
    const direction = typeof rule.direction === 'string' ? rule.direction : face
    if (!direction) return []
    return [
      {
        bone: part.bone,
        cube: typeof part.cube === 'number' ? part.cube : null,
        face,
        direction,
        condition: typeof rule.condition === 'string' ? rule.condition : 'default'
      }
    ]
  })
}

/**
 * The geometry with the faces its rules cull against `neighbour` left out,
 * and how many rules could not apply (box-UV cubes have no face to drop).
 */
export function cullBlockGeometry(
  geometry: GeometryEntry,
  rules: readonly CullingRule[],
  neighbour: { opaque: boolean; same: boolean } | null
): { geometry: GeometryEntry; culled: number; skipped: number } {
  if (!neighbour || !rules.length) return { geometry, culled: 0, skipped: 0 }
  const culls = (rule: CullingRule) =>
    rule.condition === 'default' ? neighbour.opaque : neighbour.same
  const applying = rules.filter(culls)
  if (!applying.length) return { geometry, culled: 0, skipped: 0 }
  const next = structuredClone(geometry) as GeometryEntry
  const bones = (next as unknown as { bones?: { name?: string; cubes?: { uv?: unknown }[] }[] })
    .bones
  let culled = 0
  let skipped = 0
  for (const rule of applying) {
    const bone = bones?.find(entry => entry.name?.toLowerCase() === rule.bone.toLowerCase())
    const cubes = bone?.cubes ?? []
    for (const [index, cube] of cubes.entries()) {
      if (rule.cube !== null && rule.cube !== index) continue
      const faces = rule.face ? [rule.face] : ['north', 'east', 'south', 'west', 'up', 'down']
      if (!isObject(cube.uv)) {
        skipped++
        continue
      }
      for (const face of faces)
        if (face in cube.uv) {
          delete cube.uv[face]
          culled++
        }
    }
  }
  return { geometry: next, culled, skipped }
}

/** A full block of a vanilla texture, for a neighbour. */
export function fullBlockGeometry(): GeometryEntry {
  const face = { uv: [0, 0], uv_size: [16, 16] }
  return {
    description: { identifier: 'geometry.salp.full_block', texture_width: 16, texture_height: 16 },
    bones: [
      {
        name: 'block',
        pivot: [0, 0, 0],
        cubes: [
          {
            origin: [-8, 0, -8],
            size: [16, 16, 16],
            uv: { north: face, east: face, south: face, west: face, up: face, down: face }
          }
        ]
      }
    ]
  } as unknown as GeometryEntry
}

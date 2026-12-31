import type { JigsawPlacedConnector, JigsawPlacedPiece } from '@salplabs/ide-runtime/protocol'
import type { StudioAnnotation } from '~/features/voxel-studio/engine/overlays'
import type { Box } from '~/features/voxel-studio/engine/studioTypes'
import type { Ray } from '~/features/voxel-studio/engine/voxelRaycast'
import { FACE_VECTORS, poolColor } from './jigsawModel'

export const CONNECTOR_COLORS = {
  connected: 0x4ade80,
  open: 0xfb923c,
  unused: 0x94a3b8
} as const

export function pieceBox(piece: JigsawPlacedPiece): Box {
  return {
    min: { x: piece.min[0], y: piece.min[1], z: piece.min[2] },
    max: { x: piece.max[0], y: piece.max[1], z: piece.max[2] }
  }
}

function connectorBox(connector: JigsawPlacedConnector): Box {
  const [x, y, z] = connector.position
  return { min: { x, y, z }, max: { x, y, z } }
}

type Vec3 = { x: number; y: number; z: number }

/** Distance along the ray to an axis-aligned box in world units, or null when missed. */
function rayAabbDistance(ray: Ray, min: Vec3, max: Vec3): number | null {
  let near = -Infinity
  let far = Infinity
  for (const axis of ['x', 'y', 'z'] as const) {
    const origin = ray.origin[axis]
    const direction = ray.direction[axis]
    if (Math.abs(direction) < 1e-9) {
      if (origin < min[axis] || origin > max[axis]) return null
      continue
    }
    let t1 = (min[axis] - origin) / direction
    let t2 = (max[axis] - origin) / direction
    if (t1 > t2) [t1, t2] = [t2, t1]
    near = Math.max(near, t1)
    far = Math.min(far, t2)
    if (near > far || far < 0) return null
  }
  return Math.max(0, near)
}

/** Distance along the ray to an inclusive block box, or null when missed. */
export function rayBoxDistance(ray: Ray, box: Box, inflate = 0): number | null {
  return rayAabbDistance(
    ray,
    { x: box.min.x - inflate, y: box.min.y - inflate, z: box.min.z - inflate },
    { x: box.max.x + 1 + inflate, y: box.max.y + 1 + inflate, z: box.max.z + 1 + inflate }
  )
}

/** How far the connector arrow reaches out of its cell, as drawn by the overlay. */
const CONNECTOR_ARROW_LENGTH = 1.1

/**
 * Distance to a connector as drawn: its cell plus the arrow pointing out of
 * it. Connectors often turn into air or sit inside walls, so people click the
 * arrow rather than the cell.
 */
export function connectorDistance(ray: Ray, connector: JigsawPlacedConnector): number | null {
  const cell = rayBoxDistance(ray, connectorBox(connector), 0.1)
  const direction = FACE_VECTORS[connector.facing]
  const [x, y, z] = connector.position
  // Cover the shaft and head from just outside the cell to the arrow tip.
  const from = {
    x: x + 0.5 + direction.x * 0.5,
    y: y + 0.5 + direction.y * 0.5,
    z: z + 0.5 + direction.z * 0.5
  }
  const to = {
    x: x + 0.5 + direction.x * (CONNECTOR_ARROW_LENGTH + 0.25),
    y: y + 0.5 + direction.y * (CONNECTOR_ARROW_LENGTH + 0.25),
    z: z + 0.5 + direction.z * (CONNECTOR_ARROW_LENGTH + 0.25)
  }
  const radius = 0.3
  const arrow = rayAabbDistance(
    ray,
    {
      x: Math.min(from.x, to.x) - radius,
      y: Math.min(from.y, to.y) - radius,
      z: Math.min(from.z, to.z) - radius
    },
    {
      x: Math.max(from.x, to.x) + radius,
      y: Math.max(from.y, to.y) + radius,
      z: Math.max(from.z, to.z) + radius
    }
  )
  if (cell === null) return arrow
  if (arrow === null) return cell
  return Math.min(cell, arrow)
}

/**
 * Connector under the ray. Markers are drawn on top of the blocks, so a
 * connector wins over a solid block it overlaps (`before` is the distance to
 * the first solid block); the nearest marker wins among connectors.
 */
export function pickConnector(
  ray: Ray,
  connectors: readonly JigsawPlacedConnector[],
  before = Infinity
): number | null {
  let best: number | null = null
  let bestDistance = Infinity
  connectors.forEach((connector, index) => {
    const distance = connectorDistance(ray, connector)
    // A marker up to two blocks behind the hit surface still reads as "on" it.
    if (distance === null || distance > before + 2) return
    if (distance < bestDistance) {
      best = index
      bestDistance = distance
    }
  })
  return best
}

/** The innermost (smallest) piece containing a cell; later pieces win ties. */
export function pieceAtCell(
  pieces: readonly JigsawPlacedPiece[],
  cell: { x: number; y: number; z: number }
): number | null {
  let best: number | null = null
  let bestVolume = Infinity
  pieces.forEach((piece, index) => {
    if (
      cell.x < piece.min[0] ||
      cell.x > piece.max[0] ||
      cell.y < piece.min[1] ||
      cell.y > piece.max[1] ||
      cell.z < piece.min[2] ||
      cell.z > piece.max[2]
    )
      return
    const volume =
      (piece.max[0] - piece.min[0] + 1) *
      (piece.max[1] - piece.min[1] + 1) *
      (piece.max[2] - piece.min[2] + 1)
    if (volume <= bestVolume) {
      best = index
      bestVolume = volume
    }
  })
  return best
}

/** Piece hit first along the ray, for pieces with no solid block in front. */
export function pickPiece(ray: Ray, pieces: readonly JigsawPlacedPiece[]): number | null {
  let best: number | null = null
  let bestDistance = Infinity
  pieces.forEach((piece, index) => {
    const distance = rayBoxDistance(ray, pieceBox(piece))
    if (distance !== null && distance < bestDistance) {
      best = index
      bestDistance = distance
    }
  })
  return best
}

export function jigsawAnnotations(input: {
  pieces: readonly JigsawPlacedPiece[]
  connectors: readonly JigsawPlacedConnector[]
  showPieces: boolean
  showConnectors: boolean
  selectedPiece: (piece: JigsawPlacedPiece) => boolean
  hoveredPiece: number | null
  selectedConnector: (connector: JigsawPlacedConnector) => boolean
  hoveredConnector: number | null
}): StudioAnnotation[] {
  const annotations: StudioAnnotation[] = []
  input.pieces.forEach((piece, index) => {
    const selected = input.selectedPiece(piece)
    const hovered = input.hoveredPiece === index
    if (!input.showPieces && !selected && !hovered) return
    annotations.push({
      box: pieceBox(piece),
      color: selected ? 0xfbbf24 : hovered ? 0xffffff : poolColor(piece.pool || piece.path),
      ...(selected ? { fill: 0.08, xray: true } : hovered ? { fill: 0.05, xray: true } : {})
    })
  })
  input.connectors.forEach((connector, index) => {
    const selected = input.selectedConnector(connector)
    const hovered = input.hoveredConnector === index
    if (!input.showConnectors && !selected && !hovered) return
    annotations.push({
      box: connectorBox(connector),
      color: selected ? 0xfbbf24 : hovered ? 0xffffff : CONNECTOR_COLORS[connector.state],
      fill: selected || hovered ? 0.55 : 0.35,
      xray: true,
      arrow: FACE_VECTORS[connector.facing],
      arrowLength: CONNECTOR_ARROW_LENGTH
    })
  })
  return annotations
}

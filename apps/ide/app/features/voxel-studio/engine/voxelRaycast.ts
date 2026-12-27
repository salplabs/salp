import type { Axis, Cell, Face } from './studioTypes'

export type Ray = {
  origin: Cell
  /** Normalized direction. */
  direction: Cell
}

export type VoxelHit = {
  /** The solid cell that was hit. */
  cell: Cell
  /** Face of `cell` the ray entered through. */
  face: Face
  /** The empty cell in front of `face` (where a block would be placed). */
  adjacent: Cell
  distance: number
}

const FACE_BY_AXIS: Record<Axis, [Face, Face]> = {
  // [entered while moving in +axis, entered while moving in -axis]
  x: ['west', 'east'],
  y: ['down', 'up'],
  z: ['north', 'south']
}

/**
 * Amanatides–Woo traversal. Visits every cell the ray passes through in order
 * and stops at the first cell for which `solid` returns true.
 */
export function raycastVoxels(
  ray: Ray,
  solid: (x: number, y: number, z: number) => boolean,
  maxDistance = 512
): VoxelHit | null {
  const { origin, direction } = ray
  let x = Math.floor(origin.x)
  let y = Math.floor(origin.y)
  let z = Math.floor(origin.z)
  const stepX = Math.sign(direction.x)
  const stepY = Math.sign(direction.y)
  const stepZ = Math.sign(direction.z)
  const deltaX = stepX === 0 ? Infinity : Math.abs(1 / direction.x)
  const deltaY = stepY === 0 ? Infinity : Math.abs(1 / direction.y)
  const deltaZ = stepZ === 0 ? Infinity : Math.abs(1 / direction.z)
  const boundary = (value: number, cell: number, step: number) =>
    step > 0 ? cell + 1 - value : value - cell
  let maxX = stepX === 0 ? Infinity : boundary(origin.x, x, stepX) * deltaX
  let maxY = stepY === 0 ? Infinity : boundary(origin.y, y, stepY) * deltaY
  let maxZ = stepZ === 0 ? Infinity : boundary(origin.z, z, stepZ) * deltaZ
  let axis: Axis | null = null
  let distance = 0
  // A ray starting inside a block (camera clipped into terrain) ignores that block.
  for (let guard = 0; guard < 4096 && distance <= maxDistance; guard++) {
    if (axis && solid(x, y, z)) {
      const step = axis === 'x' ? stepX : axis === 'y' ? stepY : stepZ
      const face = FACE_BY_AXIS[axis][step > 0 ? 0 : 1]
      const adjacent = { x, y, z }
      adjacent[axis] -= step
      return { cell: { x, y, z }, face, adjacent, distance }
    }
    if (maxX < maxY && maxX < maxZ) {
      x += stepX
      distance = maxX
      maxX += deltaX
      axis = 'x'
    } else if (maxY < maxZ) {
      y += stepY
      distance = maxY
      maxY += deltaY
      axis = 'y'
    } else {
      z += stepZ
      distance = maxZ
      maxZ += deltaZ
      axis = 'z'
    }
  }
  return null
}

/**
 * Intersect a ray with the plane `axis = value` (in block units) and return
 * the cell on the positive side of the plane, i.e. the layer starting at
 * `value`. Returns null when the plane is behind the camera or parallel.
 */
export function rayPlaneCell(
  ray: Ray,
  axis: Axis,
  value: number
): { cell: Cell; point: Cell } | null {
  const direction = ray.direction[axis]
  if (Math.abs(direction) < 1e-6) return null
  const distance = (value - ray.origin[axis]) / direction
  if (distance <= 0 || distance > 2048) return null
  const point = {
    x: ray.origin.x + ray.direction.x * distance,
    y: ray.origin.y + ray.direction.y * distance,
    z: ray.origin.z + ray.direction.z * distance
  }
  const cell = { x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) }
  // Place on the side the ray comes from so the cell sits on the plane.
  cell[axis] = direction < 0 ? value : value - 1
  return { cell, point }
}

/**
 * Closest point on an axis-aligned line (through `anchor` along `axis`) to a
 * ray. Used to drag handles along one axis regardless of view angle.
 */
export function rayAxisParameter(ray: Ray, anchor: Cell, axis: Axis): number | null {
  const lineDirection = { x: 0, y: 0, z: 0, [axis]: 1 } as Cell
  const w0 = {
    x: anchor.x - ray.origin.x,
    y: anchor.y - ray.origin.y,
    z: anchor.z - ray.origin.z
  }
  const dot = (a: Cell, b: Cell) => a.x * b.x + a.y * b.y + a.z * b.z
  const a = dot(lineDirection, lineDirection)
  const b = dot(lineDirection, ray.direction)
  const c = dot(ray.direction, ray.direction)
  const d = dot(lineDirection, w0)
  const e = dot(ray.direction, w0)
  const denominator = a * c - b * b
  if (Math.abs(denominator) < 1e-6) return null
  // Parameter along the axis line, relative to the anchor.
  return (b * e - c * d) / denominator
}

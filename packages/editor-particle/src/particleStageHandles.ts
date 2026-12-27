import type { ParticleEmitterShapeOutline } from './particleEmitterShape'

type Vec3 = [number, number, number]

/** What a handle edits. The first three are keys of the emitter shape. */
export type ParticleHandleKey =
  | 'offset'
  | 'radius'
  | 'half_dimensions'
  | 'direction'
  | 'acceleration'
  | 'kill_plane'
  | 'collision_radius'

/**
 * A draggable point on the stage, in Bedrock blocks relative to the emitter.
 * Axis handles move along `axis`; the others move freely in the view plane.
 */
export type ParticleStageHandle = {
  id: Exclude<ParticleHandleKey, 'half_dimensions'> | 'half-x' | 'half-y' | 'half-z'
  key: ParticleHandleKey
  position: Vec3
  axis: Vec3 | null
}

/** What the open recipe sections draw on the stage, in blocks. */
export type ParticleStageGuides = {
  outline: ParticleEmitterShapeOutline
  acceleration: Vec3 | null
  /** `[A, B, C, D]` of the plane Ax + By + Cz + D = 0. */
  killPlane: [number, number, number, number] | null
  collisionRadius: number | null
  /** What may be dragged: only values authored as plain numbers. */
  editable: readonly ParticleHandleKey[]
}

/** Blocks the acceleration arrow grows per block/s², so gravity stays on screen. */
export const PARTICLE_ACCELERATION_SCALE = 0.15

type ParticleRay = { origin: Vec3; direction: Vec3 }

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s]
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]
]
const normalize = (a: Vec3): Vec3 => {
  const length = Math.hypot(...a)
  return length > 1e-9 ? scale(a, 1 / length) : [0, 0, 0]
}
const round = (value: number) => Number(value.toFixed(3))

/** A unit vector lying in the plane with this normal. */
function tangent(normal: Vec3): Vec3 {
  const helper: Vec3 = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1]
  return normalize(cross(normal, helper))
}

/** The point of the kill plane closest to the emitter, and its unit normal. */
export function particleKillPlane(plane: readonly number[]): { point: Vec3; normal: Vec3 } | null {
  const [a = 0, b = 0, c = 0, d = 0] = plane
  const length = Math.hypot(a, b, c)
  if (length < 1e-9) return null
  const normal = scale([a, b, c], 1 / length)
  return { point: scale(normal, -d / length), normal }
}

/** Handles for what the guides draw and `editable` allows. */
export function particleStageHandles(guides: ParticleStageGuides): ParticleStageHandle[] {
  const { outline, editable } = guides
  const center = outline.offset
  const handles: ParticleStageHandle[] = []
  if (outline.kind !== 'entity_aabb' && editable.includes('offset'))
    handles.push({ id: 'offset', key: 'offset', position: center, axis: null })
  if (outline.direction && editable.includes('direction'))
    handles.push({
      id: 'direction',
      key: 'direction',
      position: add(center, outline.direction),
      axis: null
    })
  if (guides.acceleration && editable.includes('acceleration'))
    handles.push({
      id: 'acceleration',
      key: 'acceleration',
      position: add(center, scale(guides.acceleration, PARTICLE_ACCELERATION_SCALE)),
      axis: null
    })
  const plane = guides.killPlane && particleKillPlane(guides.killPlane)
  if (plane && editable.includes('kill_plane'))
    handles.push({
      id: 'kill_plane',
      key: 'kill_plane',
      position: plane.point,
      axis: plane.normal
    })
  if (guides.collisionRadius !== null && editable.includes('collision_radius'))
    handles.push({
      id: 'collision_radius',
      key: 'collision_radius',
      position: add(center, [guides.collisionRadius, 0, 0]),
      axis: [1, 0, 0]
    })
  if ((outline.kind === 'sphere' || outline.kind === 'disc') && editable.includes('radius')) {
    const axis: Vec3 = outline.kind === 'disc' ? tangent(outline.planeNormal) : [1, 0, 0]
    handles.push({
      id: 'radius',
      key: 'radius',
      position: add(center, scale(axis, outline.radius)),
      axis
    })
  }
  if (outline.kind === 'box' && editable.includes('half_dimensions'))
    for (const [index, id] of (['half-x', 'half-y', 'half-z'] as const).entries()) {
      const axis: Vec3 = [0, 0, 0]
      axis[index] = 1
      handles.push({
        id,
        key: 'half_dimensions',
        position: add(center, scale(axis, outline.halfDimensions[index]!)),
        axis
      })
    }
  return handles
}

/** Distance along `axis` from `point` to where the ray passes closest to that line. */
export function particleRayAxisParameter(ray: ParticleRay, point: Vec3, axis: Vec3): number | null {
  const d = normalize(ray.direction)
  const w = sub(ray.origin, point)
  const b = dot(axis, d)
  const denominator = 1 - b * b
  // A ray parallel to the axis gives no stable position along it.
  if (Math.abs(denominator) < 1e-6) return null
  return (dot(axis, w) - b * dot(d, w)) / denominator
}

/** Where the ray meets the plane through `point` with `normal`. */
function particleRayPlane(ray: ParticleRay, point: Vec3, normal: Vec3): Vec3 | null {
  const denominator = dot(normal, ray.direction)
  if (Math.abs(denominator) < 1e-9) return null
  const t = dot(normal, sub(point, ray.origin)) / denominator
  return t < 0 ? null : add(ray.origin, scale(ray.direction, t))
}

/**
 * The new value for a dragged handle. `viewNormal` is the camera's forward
 * direction; handles without an axis move in the plane facing the camera.
 */
export function particleHandleValue(
  handle: ParticleStageHandle,
  guides: ParticleStageGuides,
  ray: ParticleRay,
  viewNormal: Vec3
): number | number[] | null {
  const { outline } = guides
  if (!handle.axis) {
    const point = particleRayPlane(ray, handle.position, viewNormal)
    if (!point) return null
    if (handle.key === 'offset') return point.map(round)
    const arrow = sub(point, outline.offset)
    if (handle.key === 'acceleration')
      return scale(arrow, 1 / PARTICLE_ACCELERATION_SCALE).map(value => Number(value.toFixed(1)))
    const direction = normalize(arrow)
    return direction.some(Boolean)
      ? // Two decimals are finer than the hand, and readable in the Recipe.
        direction.map(component => Number(component.toFixed(2)))
      : null
  }
  if (handle.key === 'kill_plane') {
    const [a, b, c] = guides.killPlane!
    const along = particleRayAxisParameter(ray, [0, 0, 0], handle.axis)
    return along === null ? null : [a, b, c, round(-along * Math.hypot(a, b, c))]
  }
  const along = particleRayAxisParameter(ray, outline.offset, handle.axis)
  if (along === null) return null
  const size = round(Math.max(0, along))
  if (handle.key === 'radius') return size
  // Bedrock limits the collision radius to half a block.
  if (handle.key === 'collision_radius') return Math.min(0.5, size)
  const next = [...outline.halfDimensions]
  next[handle.axis.findIndex(component => component === 1)] = size
  return next
}

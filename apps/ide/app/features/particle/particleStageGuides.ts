import {
  PARTICLE_ACCELERATION_SCALE,
  particleKillPlane,
  particleStageHandles,
  type ParticleStageGuides,
  type ParticleStageHandle
} from '@salplabs/editor-particle'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '@salplabs/particle-renderer/core'
import type { PreviewColorMode } from '~/workbench/preview/previewColorMode'

type ThreeModule = typeof import('~/workbench/preview/scenePrimitives')

const GIZMO_COLOR = 0x38bdf8
const ACCELERATION_COLOR = 0xf59e0b
const KILL_PLANE_COLOR = 0xf87171
/** A handle has the hue of what it changes: deeper on a light stage, paler on a dark one. */
const HANDLE_COLORS = {
  light: { shape: 0x0284c7, motion: 0xd97706, killPlane: 0xdc2626 },
  dark: { shape: 0xbae6fd, motion: 0xfde68a, killPlane: 0xfecaca }
} as const
const HALO_OPACITY = 0.2
/** The radius of a handle in blocks. A mouse needs less to aim at than a finger. */
const HANDLE_SIZES = {
  mouse: { offset: 0.028, other: 0.023 },
  finger: { offset: 0.062, other: 0.05 }
} as const
type HandlePointer = keyof typeof HANDLE_SIZES
/** How close to its center the pointer has to get, in blocks. All of what lights up can be grabbed. */
const HANDLE_REACH = { mouse: 0.1, finger: 0.145 } as const
const CIRCLE_SEGMENTS = 48
/** Bounds the entity preview attachment passes to entity_aabb emitters. */
const ENTITY_BOUNDS = { min: [-0.5, 0, -0.5], max: [0.5, 2, 0.5] } as const

function circlePoints(three: ThreeModule, radius: number): InstanceType<ThreeModule['Vector3']>[] {
  const points = []
  for (let index = 0; index < CIRCLE_SEGMENTS; index++) {
    const start = (index / CIRCLE_SEGMENTS) * Math.PI * 2
    const end = ((index + 1) / CIRCLE_SEGMENTS) * Math.PI * 2
    points.push(
      new three.Vector3(Math.cos(start) * radius, 0, Math.sin(start) * radius),
      new three.Vector3(Math.cos(end) * radius, 0, Math.sin(end) * radius)
    )
  }
  return points
}

function segments(
  three: ThreeModule,
  points: InstanceType<ThreeModule['Vector3']>[],
  approximate: boolean,
  color = GIZMO_COLOR,
  opacity = 0.9
) {
  const geometry = new three.BufferGeometry().setFromPoints(points)
  const material = approximate
    ? new three.LineDashedMaterial({
        color,
        dashSize: 1.5,
        gapSize: 1,
        transparent: true,
        opacity,
        depthTest: false
      })
    : new three.LineBasicMaterial({ color, transparent: true, opacity, depthTest: false })
  const lines = new three.LineSegments(geometry, material)
  if (approximate) lines.computeLineDistances()
  lines.renderOrder = 10
  return lines
}

function arrow(three: ThreeModule, along: InstanceType<ThreeModule['Vector3']>, color: number) {
  const unit = BEDROCK_MODEL_UNITS_PER_BLOCK
  const length = along.length()
  const head = Math.min(unit * 0.25, length * 0.5)
  const helper = new three.ArrowHelper(
    along.clone().normalize(),
    new three.Vector3(),
    length,
    color,
    head,
    head * 0.5
  )
  helper.renderOrder = 11
  helper.traverse(child => {
    const material = (child as { material?: InstanceType<ThreeModule['Material']> }).material
    if (material) {
      material.depthTest = false
      material.transparent = true
    }
  })
  return helper
}

/**
 * The emitter's spawn volume and whatever the open recipe sections show, with
 * the handles to drag them, in model units. It is an editor overlay only:
 * drawn above particles and never part of the effect.
 */
export function createParticleGuides(
  three: ThreeModule,
  guides: ParticleStageGuides,
  mode: PreviewColorMode,
  pointer: HandlePointer
): InstanceType<ThreeModule['Group']> {
  const { outline } = guides
  const unit = BEDROCK_MODEL_UNITS_PER_BLOCK
  const group = new three.Group()
  group.name = 'particle-stage-guides'
  const size = HANDLE_SIZES[pointer]
  group.position.set(outline.offset[0] * unit, outline.offset[1] * unit, outline.offset[2] * unit)
  const approximate = outline.approximate
  const radius = Math.max(outline.radius * unit, 0.01)

  if (outline.kind === 'sphere') {
    const ring = circlePoints(three, radius)
    for (const rotation of [
      [0, 0, 0],
      [Math.PI / 2, 0, 0],
      [0, 0, Math.PI / 2]
    ] as const) {
      const lines = segments(three, ring, approximate)
      lines.rotation.set(rotation[0], rotation[1], rotation[2])
      group.add(lines)
    }
  } else if (outline.kind === 'disc') {
    const disc = new three.Group()
    disc.add(segments(three, circlePoints(three, radius), approximate))
    if (!outline.surfaceOnly) {
      disc.add(
        segments(
          three,
          [
            new three.Vector3(-radius, 0, 0),
            new three.Vector3(radius, 0, 0),
            new three.Vector3(0, 0, -radius),
            new three.Vector3(0, 0, radius)
          ],
          approximate,
          GIZMO_COLOR,
          0.35
        )
      )
    }
    disc.quaternion.setFromUnitVectors(
      new three.Vector3(0, 1, 0),
      new three.Vector3().fromArray(outline.planeNormal)
    )
    group.add(disc)
  } else if (outline.kind === 'box' || outline.kind === 'entity_aabb') {
    const [width, height, depth] =
      outline.kind === 'box'
        ? outline.halfDimensions.map(value => Math.max(value * 2 * unit, 0.01))
        : ENTITY_BOUNDS.max.map((max, axis) => (max - ENTITY_BOUNDS.min[axis]!) * unit)
    const box = new three.BoxGeometry(width, height, depth)
    const edges = new three.EdgesGeometry(box)
    box.dispose()
    const points: InstanceType<ThreeModule['Vector3']>[] = []
    const position = edges.getAttribute('position')
    for (let index = 0; index < position.count; index++)
      points.push(new three.Vector3().fromBufferAttribute(position, index))
    edges.dispose()
    const lines = segments(three, points, approximate)
    // entity_aabb spawns relative to the attached entity's box, not the offset.
    if (outline.kind === 'entity_aabb') {
      group.position.set(0, 0, 0)
      lines.position.set(0, ((ENTITY_BOUNDS.max[1] + ENTITY_BOUNDS.min[1]) / 2) * unit, 0)
    }
    group.add(lines)
  } else {
    const size = unit * 0.15
    group.add(
      segments(
        three,
        [
          new three.Vector3(-size, 0, 0),
          new three.Vector3(size, 0, 0),
          new three.Vector3(0, -size, 0),
          new three.Vector3(0, size, 0),
          new three.Vector3(0, 0, -size),
          new three.Vector3(0, 0, size)
        ],
        approximate
      )
    )
  }

  if (outline.direction)
    group.add(
      arrow(
        three,
        new three.Vector3().fromArray(outline.direction).multiplyScalar(unit),
        GIZMO_COLOR
      )
    )
  if (guides.acceleration?.some(value => Math.abs(value) > 0.05))
    group.add(
      arrow(
        three,
        new three.Vector3()
          .fromArray(guides.acceleration)
          .multiplyScalar(PARTICLE_ACCELERATION_SCALE * unit),
        ACCELERATION_COLOR
      )
    )
  if (guides.collisionRadius) {
    const ring = circlePoints(three, guides.collisionRadius * unit)
    const upright = segments(three, ring, false, ACCELERATION_COLOR)
    upright.rotation.x = Math.PI / 2
    group.add(segments(three, ring, false, ACCELERATION_COLOR), upright)
  }
  const plane = guides.killPlane && particleKillPlane(guides.killPlane)
  if (plane) {
    const quad = new three.Mesh(
      new three.PlaneGeometry(unit * 4, unit * 4),
      new three.MeshBasicMaterial({
        color: KILL_PLANE_COLOR,
        transparent: true,
        opacity: 0.18,
        side: three.DoubleSide,
        depthWrite: false
      })
    )
    quad.quaternion.setFromUnitVectors(
      new three.Vector3(0, 0, 1),
      new three.Vector3().fromArray(plane.normal)
    )
    quad.position
      .fromArray(plane.point)
      .sub(new three.Vector3().fromArray(outline.offset))
      .multiplyScalar(unit)
    group.add(quad)
  }

  // The pointer finds handles by their user data.
  const colors = HANDLE_COLORS[mode]
  for (const handle of particleStageHandles(guides)) {
    const { key } = handle
    const color =
      key === 'kill_plane'
        ? colors.killPlane
        : key === 'acceleration' || key === 'collision_radius'
          ? colors.motion
          : colors.shape
    const ball = (radius: number, opacity: number) =>
      new three.Mesh(
        new three.SphereGeometry(radius, 24, 16),
        new three.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity })
      )
    const radius = unit * (key === 'offset' ? size.offset : size.other)
    const mesh = ball(radius, 1)
    mesh.name = `particle-handle:${handle.id}`
    mesh.userData.particleHandle = handle
    mesh.renderOrder = 12
    mesh.position
      .fromArray(handle.position)
      .sub(new three.Vector3().fromArray(outline.offset))
      .multiplyScalar(unit)
    const halo = ball(radius * 1.65, HALO_OPACITY)
    mesh.userData.halo = halo
    halo.renderOrder = 11.5
    halo.position.copy(mesh.position)
    group.add(halo, mesh)
  }
  return group
}

type Guides = InstanceType<ThreeModule['Group']>
type Ray = InstanceType<ThreeModule['Raycaster']>['ray']

/**
 * The handle that the ray passes closest to. Handles are balls, so a distance to their centers
 * tells it, without testing triangles or allocating anything per pointer move.
 */
export function particleHandleAt(
  guides: Guides,
  { origin, direction }: Ray,
  pointer: HandlePointer
): ParticleStageHandle | null {
  const parent = guides.matrixWorld.elements
  const reach =
    HANDLE_REACH[pointer] *
    BEDROCK_MODEL_UNITS_PER_BLOCK *
    Math.hypot(parent[0]!, parent[1]!, parent[2]!)
  let closest = reach * reach
  let found: ParticleStageHandle | null = null
  for (const child of guides.children) {
    const handle = child.userData.particleHandle as ParticleStageHandle | undefined
    if (!handle) continue
    const world = child.matrixWorld.elements
    const x = world[12]! - origin.x
    const y = world[13]! - origin.y
    const z = world[14]! - origin.z
    const along = x * direction.x + y * direction.y + z * direction.z
    const distance = x * x + y * y + z * z - along * along
    if (along <= 0 || distance > closest) continue
    closest = distance
    found = handle
  }
  return found
}

/** Makes the handle under the pointer stand out, without building any of them again. */
export function highlightParticleHandle(guides: Guides, id: string | null) {
  for (const child of guides.children) {
    const handle = child.userData.particleHandle as ParticleStageHandle | undefined
    if (!handle) continue
    const halo = child.userData.halo as InstanceType<ThreeModule['Mesh']>
    const isHovered = handle.id === id
    child.scale.setScalar(isHovered ? 1.25 : 1)
    halo.scale.setScalar(isHovered ? 1.4 : 1)
    ;(halo.material as InstanceType<ThreeModule['MeshBasicMaterial']>).opacity = isHovered
      ? HALO_OPACITY * 2
      : HALO_OPACITY
  }
}

/** Release the geometries and materials owned by the guides. */
export function disposeParticleGuides(group: InstanceType<ThreeModule['Group']> | null) {
  group?.removeFromParent()
  group?.traverse(child => {
    const object = child as {
      geometry?: { dispose(): void }
      material?: { dispose(): void } | Array<{ dispose(): void }>
    }
    object.geometry?.dispose()
    const materials = Array.isArray(object.material)
      ? object.material
      : object.material
        ? [object.material]
        : []
    for (const material of materials) material.dispose()
  })
}

import { describe, expect, it } from 'vite-plus/test'
import type { ParticleEmitterShapeOutline } from './particleEmitterShape'
import {
  particleRayAxisParameter,
  particleHandleValue,
  particleStageHandles,
  type ParticleHandleKey,
  type ParticleStageGuides
} from './particleStageHandles'

const outline = (patch: Partial<ParticleEmitterShapeOutline>): ParticleEmitterShapeOutline => ({
  kind: 'sphere',
  offset: [0, 1, 0],
  radius: 2,
  halfDimensions: [0.5, 1, 1.5],
  planeNormal: [0, 1, 0],
  surfaceOnly: false,
  direction: null,
  approximate: false,
  ...patch
})
const ALL = ['offset', 'radius', 'half_dimensions'] as const
const guides = (
  shape: ParticleEmitterShapeOutline,
  editable: readonly ParticleHandleKey[] = ALL,
  rest: Partial<ParticleStageGuides> = {}
): ParticleStageGuides => ({
  outline: shape,
  acceleration: null,
  killPlane: null,
  collisionRadius: null,
  editable,
  ...rest
})

describe('particle stage handles', () => {
  it('places a centre handle and one per literal size', () => {
    expect(
      particleStageHandles(guides(outline({}), ALL)).map(handle => [handle.id, handle.position])
    ).toEqual([
      ['offset', [0, 1, 0]],
      ['radius', [2, 1, 0]]
    ])
    const box = particleStageHandles(guides(outline({ kind: 'box' }), ALL))
    expect(box.map(handle => handle.position)).toEqual([
      [0, 1, 0],
      [0.5, 1, 0],
      [0, 2, 0],
      [0, 1, 1.5]
    ])
    // Molang-driven sizes have no handle, and entity bounds no offset.
    expect(particleStageHandles(guides(outline({}), ['offset'])).map(handle => handle.id)).toEqual([
      'offset'
    ])
    expect(particleStageHandles(guides(outline({ kind: 'entity_aabb' }), ALL))).toEqual([])
  })

  it('puts a disc radius handle in the disc plane', () => {
    const [, radius] = particleStageHandles(
      guides(outline({ kind: 'disc', planeNormal: [1, 0, 0] }), ALL)
    )
    expect(radius!.axis![0]).toBeCloseTo(0)
    expect(Math.hypot(...radius!.axis!)).toBeCloseTo(1)
  })

  it('turns a drag into a radius, half size or offset', () => {
    const sphere = outline({})
    const [, radius] = particleStageHandles(guides(sphere, ALL))
    // Looking down -Z at x = 3: the closest point on the X axis through the centre is 3.
    expect(
      particleHandleValue(
        radius!,
        guides(sphere),
        { origin: [3, 1, 10], direction: [0, 0, -1] },
        [0, 0, -1]
      )
    ).toBe(3)
    // Dragging past the centre clamps to zero.
    expect(
      particleHandleValue(
        radius!,
        guides(sphere),
        { origin: [-1, 1, 10], direction: [0, 0, -1] },
        [0, 0, -1]
      )
    ).toBe(0)
    const box = outline({ kind: 'box' })
    const halfY = particleStageHandles(guides(box, ALL)).find(handle => handle.id === 'half-y')!
    expect(
      particleHandleValue(
        halfY,
        guides(box),
        { origin: [0, 3.5, 10], direction: [0, 0, -1] },
        [0, 0, -1]
      )
    ).toEqual([0.5, 2.5, 1.5])
    const [offset] = particleStageHandles(guides(sphere, ALL))
    expect(
      particleHandleValue(
        offset!,
        guides(sphere),
        { origin: [1, 2, 10], direction: [0, 0, -1] },
        [0, 0, -1]
      )
    ).toEqual([1, 2, 0])
  })

  it('ignores a ray parallel to the axis', () => {
    expect(
      particleRayAxisParameter({ origin: [0, 0, 5], direction: [1, 0, 0] }, [0, 0, 0], [1, 0, 0])
    ).toBeNull()
  })

  it('drags a direction, an acceleration, the kill plane and the collision radius', () => {
    const at = (x: number, y: number) => ({
      origin: [x, y, 10] as [number, number, number],
      direction: [0, 0, -1] as [number, number, number]
    })
    const scene = guides(
      outline({ direction: [0, 1, 0] }),
      ['direction', 'acceleration', 'kill_plane', 'collision_radius'],
      { acceleration: [0, -10, 0], killPlane: [0, 2, 0, 1], collisionRadius: 0.1 }
    )
    const handles = Object.fromEntries(
      particleStageHandles(scene).map(handle => [handle.id, handle])
    )
    expect(handles.direction!.position).toEqual([0, 2, 0])
    expect(handles.acceleration!.position).toEqual([0, -0.5, 0])
    expect(handles.kill_plane!.position.map(value => value + 0)).toEqual([0, -0.5, 0])
    const drag = (id: string, x: number, y: number) =>
      particleHandleValue(handles[id]!, scene, at(x, y), [0, 0, -1])
    // From the emitter's offset at y = 1.
    expect(drag('direction', 3, 1)).toEqual([1, 0, 0])
    expect(drag('direction', 0, 1)).toBeNull()
    expect(drag('acceleration', 0, 2.5)).toEqual([0, 10, 0])
    expect(drag('kill_plane', 0, -2)).toEqual([0, 2, 0, 4])
    expect(drag('collision_radius', 0.3, 1)).toBe(0.3)
    expect(drag('collision_radius', 3, 1)).toBe(0.5)
  })
})

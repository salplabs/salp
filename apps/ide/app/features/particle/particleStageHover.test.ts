// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { particleStageHandles, type ParticleStageGuides } from '@salplabs/editor-particle'
import * as three from '~/workbench/preview/scenePrimitives'
import {
  createParticleGuides,
  highlightParticleHandle,
  particleHandleAt
} from './particleStageGuides'
import { attachParticleStageInput } from './runtime/particleStageInput'

const guides: ParticleStageGuides = {
  outline: {
    kind: 'sphere',
    offset: [0, 0, 0],
    radius: 1,
    halfDimensions: [0, 0, 0],
    planeNormal: [0, 1, 0],
    direction: null,
    approximate: false,
    surfaceOnly: false
  },
  acceleration: [0, 10, 0],
  killPlane: null,
  collisionRadius: null,
  editable: ['offset', 'radius', 'acceleration']
}

/** Every point of a ball is as far from its center. */
const radiusOf = (ball: InstanceType<typeof three.Mesh>) =>
  new three.Vector3().fromArray(ball.geometry.getAttribute('position').array).length()

it.each(['mouse', 'finger'] as const)('lights up a handle once when a %s reaches it', pointer => {
  const group = createParticleGuides(three, guides, 'dark', pointer)
  const scene = new three.Scene()
  scene.add(group)
  scene.updateMatrixWorld()
  const camera = new three.PerspectiveCamera(70, 1, 0.01, 2000)
  camera.position.set(20, 30, 60)
  camera.lookAt(new three.Vector3())
  camera.updateMatrixWorld()
  camera.updateProjectionMatrix()
  const host = document.createElement('div')
  host.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400)
  const onHover = vi.fn((id: string | null) => highlightParticleHandle(group, id))
  attachParticleStageInput(host, {
    three: () => three,
    camera: () => camera,
    gizmo: () => group,
    guides: () => guides,
    onHandle: () => {},
    onHover,
    pickAt: () => null,
    onPick: undefined,
    setOrbit() {}
  })
  const handles = particleStageHandles(guides)
  expect(handles.length).toBeGreaterThan(1)
  for (const { id } of handles) {
    onHover.mockClear()
    const ball = group.getObjectByName(`particle-handle:${id}`)!
    const { x, y } = new three.Vector3().setFromMatrixPosition(ball.matrixWorld).project(camera)
    const move = (dx: number) =>
      host.dispatchEvent(
        new PointerEvent('pointermove', {
          clientX: (x + 1) * 200 + dx,
          clientY: (1 - y) * 200
        })
      )
    move(0)
    move(1)
    expect(onHover.mock.calls).toEqual([[id]])
    expect(host.style.cursor).toBe('grab')
    expect(ball.scale.x).toBeGreaterThan(1)
    host.dispatchEvent(new PointerEvent('pointerleave'))
    expect(onHover.mock.calls).toEqual([[id], [null]])
    expect(ball.scale.x).toBe(1)
  }
})

it.each(['mouse', 'finger'] as const)('lets a %s grab all of what lights up', pointer => {
  const group = createParticleGuides(three, guides, 'dark', pointer)
  const unit = 16
  for (const { id } of particleStageHandles(guides)) {
    const ball = group.getObjectByName(`particle-handle:${id}`)!
    const halo = ball.userData.halo as InstanceType<typeof three.Mesh>
    highlightParticleHandle(group, id)
    group.updateMatrixWorld()
    const lit = radiusOf(halo) * halo.scale.x
    const center = new three.Vector3().setFromMatrixPosition(ball.matrixWorld)
    const beside = (distance: number) => {
      const ray = new three.Raycaster(
        center.clone().add(new three.Vector3(distance, 0, 50)),
        new three.Vector3(0, 0, -1)
      ).ray
      return particleHandleAt(group, ray, pointer)?.id
    }
    expect(beside(lit * 0.99)).toBe(id)
    expect(beside(0.15 * unit)).not.toBe(id)
  }
})

it('makes handles less than half as large for a mouse', () => {
  const radius = (pointer: 'mouse' | 'finger') => {
    const group = createParticleGuides(three, guides, 'dark', pointer)
    const ball = group.children.find(child => child.userData.particleHandle) as InstanceType<
      typeof three.Mesh
    >
    return radiusOf(ball)
  }
  expect(radius('mouse')).toBeLessThan(radius('finger') / 2)
})

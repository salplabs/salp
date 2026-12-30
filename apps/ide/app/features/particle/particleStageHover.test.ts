// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { particleStageHandles, type ParticleStageGuides } from '@salpland/editor-particle'
import * as three from '~/shared/preview/scenePrimitives'
import { createParticleGuides, highlightParticleHandle } from './particleStageGuides'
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

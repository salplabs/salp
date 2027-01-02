// @vitest-environment jsdom
import * as three from '@salplabs/scene'
import { expect, it, vi } from 'vitest'
import { createNavigation } from './navigation'
import { DEFAULT_NAVIGATION_PREFS } from './navigationInputModel'
import type { VoxelRenderer } from './voxelRenderer'

/** A camera over a scene whose every ray ends far away, as through a gap between pieces. */
function studio() {
  const onClick = vi.fn()
  const canvas = document.createElement('canvas')
  const perspective = new three.PerspectiveCamera(50, 1)
  const orthographic = new three.OrthographicCamera()
  const renderer = {
    three,
    perspective,
    orthographic,
    camera: perspective,
    size: { width: 100, height: 100 },
    setOrthographic() {},
    screenRay: () => ({ origin: perspective.position, direction: { x: 0, y: 0, z: -1 } })
  } as unknown as VoxelRenderer
  const navigation = createNavigation({
    renderer,
    canvas,
    pointAt: () => ({ x: 500, y: 0, z: 500 }),
    onChange() {},
    onClick,
    prefs: () => ({ ...DEFAULT_NAVIGATION_PREFS, smooth: false })
  })
  const drag = (button: number, shiftKey = false) => {
    const event = (type: string, clientX: number) =>
      Object.assign(new MouseEvent(type, { button, shiftKey, clientX, clientY: 50 }), {
        pointerId: 1
      }) as PointerEvent
    canvas.setPointerCapture = () => {}
    navigation.pointerDown(event('pointerdown', 50))
    window.dispatchEvent(event('pointermove', 80))
    window.dispatchEvent(event('pointerup', 80))
  }
  return { navigation, drag, canvas, onClick }
}

const box = { min: { x: 0, y: 0, z: 0 }, max: { x: 19, y: 9, z: 29 } }
const center = { x: 10, y: 5, z: 15 }

it('orbits the center of what was framed', () => {
  const { navigation, drag } = studio()
  navigation.frameBox(box)
  const before = navigation.position
  drag(1)
  drag(1)
  expect(navigation.snapshot().target).toEqual(center)
  expect(navigation.position).not.toEqual(before)
})

it('orbits the point under the pointer again once the camera moved elsewhere', () => {
  const { navigation, drag } = studio()
  navigation.frameBox(box)
  drag(1, true)
  drag(1)
  expect(navigation.snapshot().target).toEqual({ x: 500, y: 0, z: 500 })
})

it('follows two fingers on a trackpad as it follows a drag', () => {
  const dragged = studio()
  const scrolled = studio()
  for (const { navigation } of [dragged, scrolled]) navigation.frameBox(box)
  const { yaw } = dragged.navigation
  dragged.drag(1)
  // Fingers that go right scroll to the left.
  const event = new WheelEvent('wheel', { deltaX: -30, deltaY: 0 })
  scrolled.navigation.wheel(Object.assign(event, { wheelDeltaX: 90, wheelDeltaY: 0 }))
  const turn = dragged.navigation.yaw - yaw
  expect(turn).not.toBe(0)
  expect(Math.sign(scrolled.navigation.yaw - yaw)).toBe(Math.sign(turn))
})

it('finishes a click even if the pointer was released before capture', () => {
  const { navigation, canvas, onClick } = studio()
  canvas.setPointerCapture = () => {
    throw new DOMException('Pointer released', 'NotFoundError')
  }
  try {
    navigation.pointerDown(new PointerEvent('pointerdown', { pointerId: 7, button: 2 }))
    const release = new PointerEvent('pointerup', { pointerId: 7, button: 2 })
    window.dispatchEvent(release)
    expect(onClick).toHaveBeenCalledWith(2, release)
    expect(navigation.pointerDown(new PointerEvent('pointerdown', { button: 0 }))).toBe(false)
  } finally {
    navigation.cancelInput()
  }
})

it('releases the gizmo that captured the pointer on cancellation', () => {
  const { navigation, onClick } = studio()
  const gizmo = document.createElement('button')
  gizmo.setPointerCapture = vi.fn()
  gizmo.releasePointerCapture = vi.fn()
  gizmo.addEventListener('pointerdown', event => navigation.pointerDown(event, 'pan'))
  gizmo.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 8 }))
  navigation.cancelInput()
  expect(gizmo.releasePointerCapture).toHaveBeenCalledWith(8)
  expect(onClick).not.toHaveBeenCalled()
})

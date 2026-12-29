// @vitest-environment jsdom
import * as three from '@salpland/scene'
import { expect, it } from 'vitest'
import { createNavigation } from './navigation'
import { DEFAULT_NAVIGATION_PREFS } from './navigationInputModel'
import type { VoxelRenderer } from './voxelRenderer'

/** A camera over a scene whose every ray ends far away, as through a gap between pieces. */
function studio() {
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
  return { navigation, drag }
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

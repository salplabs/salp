import { PerspectiveCamera } from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { expect, it } from 'vitest'
import { updateOrbitDamping } from './orbitDamping'

/** The angle left to glide after 200 ms, as a share of the released spin. */
function remaining(hz: number) {
  const controls = new OrbitControls(new PerspectiveCamera())
  controls.enableDamping = true
  controls.object.position.set(0, 0, 5)
  const spin = (controls as unknown as { _sphericalDelta: { theta: number } })._sphericalDelta
  spin.theta = 1
  for (let frame = 0; frame < hz / 5; frame++) updateOrbitDamping(controls, 0.05, 1 / hz)
  expect(controls.getAzimuthalAngle()).toBeCloseTo(1 - spin.theta)
  return spin.theta
}

it('damps an orbit equally at 60, 120 and 240 Hz', () => {
  expect(remaining(60)).toBeCloseTo(0.95 ** 12)
  expect(remaining(120)).toBeCloseTo(0.95 ** 12)
  expect(remaining(240)).toBeCloseTo(0.95 ** 12)
})

import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'

/**
 * Update damped controls so a released orbit glides equally long at every
 * refresh rate. OrbitControls applies its factor once per update, whatever
 * time has passed; `factorAt60` is the factor for a 60 Hz frame.
 */
export function updateOrbitDamping(
  controls: Pick<OrbitControls, 'dampingFactor' | 'update'>,
  factorAt60: number,
  deltaSeconds: number
) {
  controls.dampingFactor = 1 - (1 - factorAt60) ** (deltaSeconds * 60)
  controls.update()
}

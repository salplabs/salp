import { DoubleSide, type BufferGeometry, type Material, type Object3D } from 'three'
import type { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'

type Handle = Object3D & { geometry: BufferGeometry; material: Material | Material[] }
type HandleGroup = { children: Handle[]; remove: (handle: Handle) => void }
type ControlGizmo = { gizmo: Record<string, HandleGroup>; picker: Record<string, HandleGroup> }

/** Keep visible handles and their hit targets in authored Bedrock axis space. */
export function configureBedrockTransformHandles(controls: TransformControls): void {
  const gizmo = (controls as unknown as { _gizmo?: ControlGizmo })._gizmo
  if (!gizmo) return
  for (const family of [gizmo.gizmo, gizmo.picker]) {
    for (const mode of ['translate', 'scale']) {
      const group = family[mode]
      if (!group) continue
      for (const handle of [...group.children]) {
        if (handle.userData.bedrockAxes) continue
        const axis = ['X', 'Y', 'Z'].indexOf(handle.name)
        handle.geometry.computeBoundingBox()
        const bounds = handle.geometry.boundingBox
        // Three supplies tips on both ends, but its shaft marks viewer +X.
        // One positive tip per axis makes the authored direction unambiguous.
        if (axis >= 0 && bounds && bounds.max.getComponent(axis) <= 1e-6) {
          group.remove(handle)
          handle.geometry.dispose()
          continue
        }
        if (handle.name.includes('X') && handle.name !== 'XYZ') handle.geometry.scale(-1, 1, 1)
        for (const material of Array.isArray(handle.material)
          ? handle.material
          : [handle.material]) {
          material.side = DoubleSide
          material.needsUpdate = true
        }
        handle.userData.bedrockAxes = true
      }
    }
  }
}

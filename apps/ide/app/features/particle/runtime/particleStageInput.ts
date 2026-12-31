import {
  particleHandleValue,
  type ParticleStageGuides,
  type ParticleStageHandle
} from '@salplabs/editor-particle'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '@salplabs/particle-renderer/core'
import { particleHandleAt } from '../particleStageGuides'
import type { ParticlePreviewPanelInput, ThreeModule } from './particlePreviewContracts'

type Vec3 = [number, number, number]
type Group = InstanceType<ThreeModule['Group']>
type Camera = InstanceType<ThreeModule['Camera']>

type Bindings = {
  three(): ThreeModule | null
  camera(): Camera | null
  gizmo(): Group | null
  guides(): ParticleStageGuides | null | undefined
  onHandle: ParticlePreviewPanelInput['onHandle']
  /** Runs only when the pointer reaches another handle, or leaves one. */
  onHover(id: string | null): void
  pickAt(event: PointerEvent): number | null
  onPick: ParticlePreviewPanelInput['onPick']
  /** Orbit controls stay off while a handle is dragged. */
  setOrbit(enabled: boolean): void
}

/**
 * Drag the stage's handles. Listeners sit on the
 * canvas host in the capture phase, so a press on a handle never reaches the
 * orbit controls; any other press orbits as usual.
 */
export function attachParticleStageInput(host: HTMLElement, bindings: Bindings): () => void {
  let raycaster: InstanceType<ThreeModule['Raycaster']> | undefined
  let hovered: string | null = null
  let press: { x: number; y: number } | null = null
  let drag: { handle: ParticleStageHandle; pointerId: number; rect: DOMRect } | null = null

  function hit(event: PointerEvent): ParticleStageHandle | null {
    const three = bindings.three()
    const camera = bindings.camera()
    const gizmo = bindings.gizmo()
    if (!three || !camera || !gizmo) return null
    raycaster ??= new three.Raycaster()
    raycaster.setFromCamera(pointer(three, event), camera)
    // A laptop with a touchscreen has handles for a mouse, but a finger still needs more room.
    return particleHandleAt(
      gizmo,
      raycaster.ray,
      event.pointerType === 'touch' ? 'finger' : 'mouse'
    )
  }

  function pointer(three: ThreeModule, event: PointerEvent, rect = host.getBoundingClientRect()) {
    return new three.Vector2(
      ((event.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
      -((event.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1
    )
  }

  /** The pointer ray and view direction in the emitter's parent space, in blocks. */
  function localRay(event: PointerEvent, rect: DOMRect) {
    const three = bindings.three()
    const camera = bindings.camera()
    const parent = bindings.gizmo()?.parent
    if (!three || !camera || !parent) return null
    const raycaster = new three.Raycaster()
    raycaster.setFromCamera(pointer(three, event, rect), camera)
    parent.updateWorldMatrix(true, false)
    const inverse = parent.matrixWorld.clone().invert()
    const origin = raycaster.ray.origin.clone().applyMatrix4(inverse)
    const direction = raycaster.ray.direction.clone().transformDirection(inverse)
    const view = camera.getWorldDirection(new three.Vector3()).transformDirection(inverse)
    const unit = BEDROCK_MODEL_UNITS_PER_BLOCK
    return {
      ray: {
        origin: [origin.x / unit, origin.y / unit, origin.z / unit] as Vec3,
        direction: [direction.x, direction.y, direction.z] as Vec3
      },
      view: [view.x, view.y, view.z] as Vec3
    }
  }

  function onDown(event: PointerEvent) {
    if (event.button !== 0) return
    press = { x: event.clientX, y: event.clientY }
    if (!bindings.onHandle) return
    const handle = hit(event)
    if (!handle) return
    press = null
    event.preventDefault()
    event.stopPropagation()
    // The stage keeps its place during a drag, and measuring it again would force a layout.
    drag = { handle, pointerId: event.pointerId, rect: host.getBoundingClientRect() }
    bindings.setOrbit(false)
    hover(handle.id)
    host.style.cursor = 'grabbing'
    bindings.onHandle('start', handle.key, null)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  function onMove(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointerId) return
    const guides = bindings.guides()
    const local = localRay(event, drag.rect)
    if (!guides || !local) return
    const value = particleHandleValue(drag.handle, guides, local.ray, local.view)
    if (value !== null) bindings.onHandle?.('move', drag.handle.key, value)
  }

  function onUp(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointerId) return
    const key = drag.handle.key
    drag = null
    bindings.setOrbit(true)
    host.style.cursor = ''
    // A finger hovers nothing, and a mouse may be released outside of the stage.
    if (event.pointerType !== 'mouse' || !host.contains(event.target as Node)) hover(null)
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    bindings.onHandle?.('end', key, null)
  }

  /** A press that stays put picks the particle there; one that moves orbits. */
  function onRelease(event: PointerEvent) {
    const start = press
    press = null
    if (!start || !bindings.onPick) return
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return
    bindings.onPick(bindings.pickAt(event))
  }

  function hover(id: string | null) {
    if (id === hovered) return
    hovered = id
    bindings.onHover(id)
  }

  /** A grab cursor and a brighter handle tell the user they can drag it. */
  function onHover(event: PointerEvent) {
    if (drag || event.buttons) return
    const handle = bindings.onHandle ? hit(event) : null
    hover(handle?.id ?? null)
    host.style.cursor = handle ? 'grab' : ''
  }

  function onLeave() {
    if (!drag) hover(null)
  }

  host.addEventListener('pointerdown', onDown, { capture: true })
  host.addEventListener('pointermove', onHover)
  host.addEventListener('pointerleave', onLeave)
  host.addEventListener('pointerup', onRelease)
  return () => {
    host.removeEventListener('pointerdown', onDown, { capture: true })
    host.removeEventListener('pointermove', onHover)
    host.removeEventListener('pointerleave', onLeave)
    host.removeEventListener('pointerup', onRelease)
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    if (!drag) return
    const key = drag.handle.key
    drag = null
    bindings.setOrbit(true)
    // The document outlives the stage, so its gesture has to end here.
    bindings.onHandle?.('end', key, null)
  }
}

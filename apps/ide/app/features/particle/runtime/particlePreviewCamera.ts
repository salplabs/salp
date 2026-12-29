import type { StoreSetter } from '@solidjs/signals'
import type { Accessor } from '@solidjs/signals'
import type { AssetChange } from '@salpland/asset-source'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '@salpland/particle-renderer/core'
import type { ParticleBounds, ParticleRuntime } from '@salpland/particle-renderer/three'
import type {
  Box3,
  OrthographicCamera,
  PerspectiveCamera,
  Camera,
  Group,
  Object3DEventMap,
  WebGLRenderer
} from 'three'
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { PreviewCameraView } from '~/shared/preview/previewContracts'
import type { StudioCell, StudioReadCell } from '../../studio/runtime/types'
import { createParticleGuides, disposeParticleGuides } from '../particleStageGuides'
import type { ParticlePreviewSettings } from '../types'
import type { CameraSnapshot, ParticlePreviewPanelInput } from './particlePreviewContracts'

type Context = {
  camera: PerspectiveCamera | OrthographicCamera | null
  controls: OrbitControls<Camera> | null
  cameraSnapshot: CameraSnapshot | null
  props: Readonly<ParticlePreviewPanelInput>
  cameraView: StudioCell<PreviewCameraView>
  texturePath: string | null
  assetChangeUnsubscribe: (() => void) | undefined
  onAssetChange: (change: AssetChange) => Promise<void>
  renderer: WebGLRenderer | null
  canvasSize: () => { width: number; height: number }
  projection: StudioCell<'perspective' | 'orthographic'>
  threeModule: typeof import('three') | null
  runtime: Accessor<ParticleRuntime | null>
  setLocalSettings: StoreSetter<ParticlePreviewSettings>
  emitterGizmo: Group<Object3DEventMap> | null
  previewSettings: StudioReadCell<ParticlePreviewSettings>
  attachmentGroup: Group<Object3DEventMap> | null
  requestFrame: () => void
}
/** Shared particle preview camera algorithms, retaining the controller's single state owner. */
export function createParticlePreviewCamera(bindings: Context) {
  function captureCameraSnapshot() {
    if (!bindings.camera || !bindings.controls) return
    bindings.cameraSnapshot = {
      path: bindings.props.path,
      position: [
        bindings.camera.position.x,
        bindings.camera.position.y,
        bindings.camera.position.z
      ],
      target: [bindings.controls.target.x, bindings.controls.target.y, bindings.controls.target.z],
      view: bindings.cameraView[0](),
      up: bindings.camera.up.toArray() as [number, number, number],
      zoom: bindings.camera.zoom
    }
  }

  function bindTexturePath(path: string | null) {
    if (bindings.texturePath === path && bindings.assetChangeUnsubscribe) return
    bindings.assetChangeUnsubscribe?.()
    bindings.assetChangeUnsubscribe = undefined
    bindings.texturePath = path
    const context = bindings.props.context
    if (!context) return
    if (context.subscribeAssetChanges) {
      bindings.assetChangeUnsubscribe = context.subscribeAssetChanges(
        change => void bindings.onAssetChange(change)
      )
      return
    }
    if (context.assetStore) {
      const paths = [bindings.props.path, ...(path ? [path] : [])]
      bindings.assetChangeUnsubscribe = context.assetStore.subscribeAsset(
        paths,
        change => void bindings.onAssetChange(change)
      )
    }
  }

  function resize() {
    if (!bindings.renderer || !bindings.camera) return
    const { width, height } = bindings.canvasSize()
    bindings.renderer.setSize(width, height, false)
    if ('aspect' in bindings.camera) bindings.camera.aspect = width / height
    else {
      const halfHeight = (bindings.camera.top - bindings.camera.bottom) / 2
      bindings.camera.left = (-halfHeight * width) / height
      bindings.camera.right = (halfHeight * width) / height
    }
    bindings.camera.updateProjectionMatrix()
    bindings.requestFrame()
  }

  function setProjection(value: 'perspective' | 'orthographic') {
    bindings.projection[1](value)
    if (!bindings.camera || !bindings.controls || !bindings.threeModule) return
    if ((value === 'perspective') === 'aspect' in bindings.camera) return
    const { width, height } = bindings.canvasSize()
    const previous = bindings.camera
    const distance = Math.max(1, previous.position.distanceTo(bindings.controls.target))
    const halfHeight = distance * Math.tan((70 * Math.PI) / 360)
    bindings.camera =
      value === 'perspective'
        ? new bindings.threeModule.PerspectiveCamera(70, width / height, 0.01, 2000)
        : new bindings.threeModule.OrthographicCamera(
            (-halfHeight * width) / height,
            (halfHeight * width) / height,
            halfHeight,
            -halfHeight,
            0.01,
            2000
          )
    bindings.camera.position.copy(previous.position)
    bindings.camera.up.copy(previous.up)
    bindings.camera.quaternion.copy(previous.quaternion)
    if ('top' in previous && value === 'perspective') {
      const distance =
        (previous.top - previous.bottom) / (2 * previous.zoom * Math.tan((70 * Math.PI) / 360))
      bindings.camera.position
        .copy(bindings.controls.target)
        .add(
          previous.position
            .clone()
            .sub(bindings.controls.target)
            .normalize()
            .multiplyScalar(distance)
        )
    }
    bindings.controls.object = bindings.camera
    bindings.camera.updateProjectionMatrix()
    bindings.runtime()?.setCamera(bindings.camera)
    bindings.requestFrame()
  }

  function setCameraView(view: PreviewCameraView) {
    const requested = view === 'side' ? 'right' : view
    bindings.cameraView[1](requested)
    setProjection(view === 'perspective' ? 'perspective' : 'orthographic')
    if (!bindings.camera || !bindings.controls || !bindings.threeModule) return
    const distance = Math.max(
      BEDROCK_MODEL_UNITS_PER_BLOCK,
      bindings.camera.position.distanceTo(bindings.controls.target)
    )
    const direction: Record<string, [number, number, number]> = {
      perspective: [1, 0.5, 1],
      front: [0, 0, -1],
      back: [0, 0, 1],
      right: [1, 0, 0],
      left: [-1, 0, 0],
      top: [0, 1, 0],
      bottom: [0, -1, 0]
    }
    bindings.camera.up.set(0, 1, 0)
    if (view === 'top' || view === 'bottom') bindings.camera.up.set(0, 0, view === 'top' ? -1 : 1)
    bindings.camera.position
      .copy(bindings.controls.target)
      .add(
        new bindings.threeModule.Vector3(...direction[requested]!)
          .normalize()
          .multiplyScalar(distance)
      )
    bindings.camera.lookAt(bindings.controls.target)
    bindings.controls.update()
  }

  /** Frame what the effect covers over its whole run, or only the particles alive now. */
  function frameAll(covered?: ParticleBounds | null, beside?: Box3 | null) {
    if (!bindings.camera || !bindings.controls || !bindings.threeModule) return
    const bounds = new bindings.threeModule.Box3()
    if (covered) {
      bounds.min.set(...covered.min)
      bounds.max.set(...covered.max)
    }
    for (const effect of covered ? [] : (bindings.runtime()?.effects ?? [])) {
      for (const particle of effect.particles) {
        const extent = Math.max(particle.size.x, particle.size.y)
        const margin = new bindings.threeModule.Vector3(extent, extent, extent)
        bounds.expandByPoint(particle.worldPosition.clone().sub(margin))
        bounds.expandByPoint(particle.worldPosition.clone().add(margin))
      }
    }
    if (beside) bounds.union(beside)
    if (bounds.isEmpty())
      bounds.setFromCenterAndSize(
        new bindings.threeModule.Vector3(),
        new bindings.threeModule.Vector3(32, 32, 32)
      )
    const center = bounds.getCenter(new bindings.threeModule.Vector3())
    const radius = Math.max(8, bounds.getSize(new bindings.threeModule.Vector3()).length() / 2)
    const direction = bindings.camera.position.clone().sub(bindings.controls.target).normalize()
    bindings.controls.target.copy(center)
    bindings.camera.position
      .copy(center)
      .addScaledVector(direction, (radius / Math.sin((70 * Math.PI) / 360)) * 1.25)
    if (!('aspect' in bindings.camera)) {
      const { width, height } = bindings.canvasSize()
      bindings.camera.top = radius * 1.25
      bindings.camera.bottom = -bindings.camera.top
      bindings.camera.left = (-bindings.camera.top * width) / height
      bindings.camera.right = -bindings.camera.left
      bindings.camera.zoom = 1
    }
    bindings.camera.lookAt(center)
    bindings.camera.updateProjectionMatrix()
    bindings.controls.update()
    bindings.requestFrame()
  }

  function toggleProjection() {
    setProjection(bindings.projection[0]() === 'perspective' ? 'orthographic' : 'perspective')
  }
  function setDisplay(key: 'showGrid' | 'showAxes' | 'showEmitterShape', value: boolean) {
    bindings.setLocalSettings(draft => {
      draft[key] = value
    })
  }

  /** Rebuild the guides; they follow the attachment like the emitter does. */
  function syncEmitterGizmo() {
    disposeParticleGuides(bindings.emitterGizmo)
    bindings.emitterGizmo = null
    bindings.requestFrame()
    const guides = bindings.props.guides
    if (
      !bindings.threeModule ||
      !bindings.attachmentGroup ||
      !guides ||
      !bindings.previewSettings().showEmitterShape
    )
      return
    bindings.emitterGizmo = createParticleGuides(bindings.threeModule, guides)
    bindings.attachmentGroup.add(bindings.emitterGizmo)
  }

  return {
    captureCameraSnapshot,
    bindTexturePath,
    resize,
    setProjection,
    setCameraView,
    frameAll,
    toggleProjection,
    setDisplay,
    syncEmitterGizmo
  }
}

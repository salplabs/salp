import { CAMERA_VIEW_DIRECTIONS } from './scene/directions'
import { MathUtils, OrthographicCamera, PerspectiveCamera, Vector3 } from '@salplabs/scene'
import { ViewportOrbit } from './viewportOrbit'
import type { BedrockTransformHandles } from './bedrockTransformHandles'
import { ViewportRenderer } from './scene/viewportRenderer'

/** `side` is the historical name of the `right` view. */
export type ModelViewerCameraView =
  | 'perspective'
  | 'front'
  | 'back'
  | 'left'
  | 'right'
  | 'top'
  | 'bottom'
  | 'side'
export type ModelViewerProjection = 'perspective' | 'orthographic'
export type ModelViewerCameraState = {
  /** Camera orientation in viewer space (x, y, z, w). */
  quaternion: [number, number, number, number]
  projection: ModelViewerProjection
}

const CAMERA_TWEEN_MS = 180
/** Where a camera looks from, to look from there again. */
export type ModelViewerViewport = {
  projection: ModelViewerProjection
  position: [number, number, number]
  rotation: [number, number, number]
  up: [number, number, number]
  target: [number, number, number]
  zoom: number
}

export function setCameraAspect(camera: PerspectiveCamera | OrthographicCamera, aspect: number) {
  if (camera instanceof PerspectiveCamera) camera.aspect = aspect
  else {
    camera.left = -aspect
    camera.right = aspect
    camera.top = 1
    camera.bottom = -1
  }
  camera.updateProjectionMatrix()
}

export interface CameraOptions {
  antialias?: boolean
  width: number
  height: number
  /** The view stays empty, because its GPU went away and did not come back. */
  onLost?: () => void
}

export abstract class ViewportCamera {
  protected abstract framingSphere(): { center: Vector3; radius: number }
  protected abstract transformControls: Pick<BedrockTransformHandles, 'camera'>
  abstract requestRendering(immediate?: boolean): void
  protected renderer: ViewportRenderer
  protected camera: PerspectiveCamera | OrthographicCamera
  protected readonly perspectiveCamera: PerspectiveCamera
  protected readonly orthographicCamera: OrthographicCamera
  protected cameraListeners = new Set<(state: ModelViewerCameraState) => void>()
  protected cameraTween: {
    start: number
    fromPosition: Vector3
    toPosition: Vector3
    fromTarget: Vector3
    toTarget: Vector3
    fromZoom: number
    toZoom: number
  } | null = null
  protected cameraMoved = false
  protected controls: ViewportOrbit
  protected disposed = false
  protected width: number
  protected height: number
  protected readonly onControlsChange = () => {
    this.cameraMoved = true
    this.requestRendering()
  }
  protected readonly onControlsStart = () => {
    this.cameraTween = null
  }

  constructor(canvasElement: HTMLCanvasElement, options: CameraOptions) {
    this.width = options.width
    this.height = options.height
    this.renderer = new ViewportRenderer(canvasElement, {
      antialias: options.antialias ?? false,
      restored: () => this.requestRendering(),
      failed: options.onLost,
      share: true
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.perspectiveCamera = new PerspectiveCamera(70, 2, 0.1, 1000)
    this.perspectiveCamera.position.set(-20, 20, -20)
    this.perspectiveCamera.updateProjectionMatrix()
    // Negative near keeps geometry behind the eye visible while ortho zoom
    // changes only the frustum, never the camera distance.
    this.orthographicCamera = new OrthographicCamera(-1, 1, 1, -1, -5000, 5000)
    this.camera = this.perspectiveCamera
    this.controls = new ViewportOrbit(
      this.camera,
      canvasElement,
      this.onControlsChange,
      this.onControlsStart
    )
  }
  protected updateCameraAspect() {
    const aspect = this.width / Math.max(1, this.height)
    setCameraAspect(this.perspectiveCamera, aspect)
    setCameraAspect(this.orthographicCamera, aspect)
  }

  /** Resize without reframing the camera. */
  setSize(width: number, height: number) {
    if (this.disposed) return
    this.width = Math.max(1, width)
    this.height = Math.max(1, height)
    this.renderer.setSize(this.width, this.height)
    this.updateCameraAspect()
    this.requestRendering(true)
  }

  setCameraView(view: ModelViewerCameraView) {
    const key = view === 'side' ? 'right' : view
    const { center, radius } = this.framingSphere()
    // Axis-aligned views are orthographic, like Blockbench's numpad views.
    this.setProjection(key === 'perspective' ? 'perspective' : 'orthographic', { notify: false })
    this.moveCameraTo(center, new Vector3(...CAMERA_VIEW_DIRECTIONS[key]).normalize(), radius * 1.3)
  }

  getProjection(): ModelViewerProjection {
    return this.camera === this.orthographicCamera ? 'orthographic' : 'perspective'
  }

  /**
   * Swap between perspective and orthographic projection in place. The
   * apparent size at the orbit target is preserved across the swap.
   */
  setProjection(next: ModelViewerProjection, options: { notify?: boolean } = {}) {
    if (this.disposed || next === this.getProjection()) return
    const target = this.controls.target
    const from = this.camera
    const to = next === 'orthographic' ? this.orthographicCamera : this.perspectiveCamera
    const halfFov = MathUtils.degToRad(this.perspectiveCamera.fov) / 2
    to.position.copy(from.position)
    to.quaternion.copy(from.quaternion)
    to.up.copy(from.up)
    if (to === this.orthographicCamera) {
      const distance = Math.max(from.position.distanceTo(target), 1e-3)
      this.orthographicCamera.zoom = 1 / (distance * Math.tan(halfFov))
    } else {
      const visibleHalfHeight = 1 / Math.max(this.orthographicCamera.zoom, 1e-6)
      const distance = visibleHalfHeight / Math.tan(halfFov)
      const direction = from.position.clone().sub(target)
      if (direction.lengthSq() < 1e-8) direction.set(...CAMERA_VIEW_DIRECTIONS.perspective)
      to.position.copy(target).addScaledVector(direction.normalize(), distance)
      this.perspectiveCamera.far = Math.max(1000, distance * 8)
    }
    this.camera = to
    this.cameraTween = null
    this.controls.object = to
    this.transformControls.camera = to
    this.updateCameraAspect()
    this.controls.update(false)
    if (options.notify !== false) this.notifyCameraListeners()
    this.requestRendering(true)
  }

  /** Subscribe to camera orientation/projection changes (nav gizmo, HUD). */
  addCameraListener(listener: (state: ModelViewerCameraState) => void): () => void {
    this.cameraListeners.add(listener)
    listener(this.getCameraState())
    return () => {
      this.cameraListeners.delete(listener)
    }
  }

  getCameraState(): ModelViewerCameraState {
    const { x, y, z, w } = this.camera.quaternion
    return { quaternion: [x, y, z, w], projection: this.getProjection() }
  }

  protected notifyCameraListeners() {
    if (this.cameraListeners.size === 0) return
    const state = this.getCameraState()
    for (const listener of this.cameraListeners) listener(state)
  }

  /** Camera distance at which a sphere of `radius` fills the narrower frustum side. */
  protected perspectiveFitDistance(radius: number) {
    const halfFov = MathUtils.degToRad(this.perspectiveCamera.fov) / 2
    const aspect = this.width / Math.max(1, this.height)
    // Horizontal half-angle from the vertical FOV and aspect ratio.
    const halfHorizontal = Math.atan(Math.tan(halfFov) * aspect)
    return radius / Math.sin(Math.min(halfFov, halfHorizontal))
  }

  protected moveCameraTo(center: Vector3, direction: Vector3, radius: number) {
    const aspect = this.width / Math.max(1, this.height)
    // Fit the sphere against the narrower frustum dimension.
    const fit = radius / Math.min(1, aspect)
    const distance =
      this.getProjection() === 'orthographic'
        ? Math.max(radius * 4, 64)
        : this.perspectiveFitDistance(radius)
    const toPosition = center.clone().addScaledVector(direction, distance)
    const toZoom = this.getProjection() === 'orthographic' ? 1 / fit : this.camera.zoom
    if (this.getProjection() === 'perspective')
      this.perspectiveCamera.far = Math.max(1000, distance * 8)
    this.controls.update(false)
    this.cameraTween = {
      start: performance.now(),
      fromPosition: this.camera.position.clone(),
      toPosition,
      fromTarget: this.controls.target.clone(),
      toTarget: center.clone(),
      fromZoom: this.camera.zoom,
      toZoom
    }
    this.requestRendering()
  }

  protected stepCameraTween(now: number) {
    const tween = this.cameraTween
    if (!tween) return
    const linear = Math.min(1, (now - tween.start) / CAMERA_TWEEN_MS)
    const t = 1 - Math.pow(1 - linear, 3)
    this.camera.position.lerpVectors(tween.fromPosition, tween.toPosition, t)
    this.controls.target.lerpVectors(tween.fromTarget, tween.toTarget, t)
    this.camera.zoom = tween.fromZoom + (tween.toZoom - tween.fromZoom) * t
    this.camera.updateProjectionMatrix()
    this.camera.lookAt(this.controls.target)
    if (linear >= 1) this.cameraTween = null
    this.notifyCameraListeners()
  }

  /** Look from a viewport that an earlier viewer of the same model had. */
  setViewport(viewport: ModelViewerViewport) {
    if (this.disposed) return
    this.cameraTween = null
    this.restoreViewport(viewport)
    const distance = this.camera.position.distanceTo(this.controls.target)
    this.perspectiveCamera.far = Math.max(this.perspectiveCamera.far, distance * 8)
    this.perspectiveCamera.updateProjectionMatrix()
    this.notifyCameraListeners()
    this.requestRendering()
  }

  protected captureViewport(): ModelViewerViewport {
    return {
      projection: this.getProjection(),
      position: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      rotation: [this.camera.rotation.x, this.camera.rotation.y, this.camera.rotation.z],
      up: [this.camera.up.x, this.camera.up.y, this.camera.up.z],
      target: [this.controls.target.x, this.controls.target.y, this.controls.target.z],
      zoom: this.camera.zoom
    }
  }

  protected restoreViewport(viewport: ModelViewerViewport) {
    if (viewport.projection !== this.getProjection())
      this.setProjection(viewport.projection, { notify: false })
    this.camera.position.set(...viewport.position)
    this.camera.rotation.set(...viewport.rotation)
    this.camera.up.set(...viewport.up)
    this.camera.zoom = viewport.zoom
    this.camera.updateProjectionMatrix()
    this.controls.target.set(...viewport.target)
    this.controls.update(false)
  }

  /** Frame the whole model from the default three-quarter front view. */
  positionCamera() {
    if (this.getProjection() !== 'perspective') this.setProjection('perspective', { notify: false })
    const { center, radius } = this.framingSphere()
    const distance = this.perspectiveFitDistance(radius * 1.5 * 0.8)
    const direction = new Vector3(...CAMERA_VIEW_DIRECTIONS.perspective).normalize()
    this.cameraTween = null
    this.camera.position.copy(center).addScaledVector(direction, distance)
    this.perspectiveCamera.far = Math.max(1000, distance * 12)
    this.controls.target.copy(center)
    this.camera.updateProjectionMatrix()
    this.controls.update(false)
    this.notifyCameraListeners()
    this.requestRendering()
  }
}

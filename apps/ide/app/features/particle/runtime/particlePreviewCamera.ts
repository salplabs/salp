import { expandBillboardBounds } from '@salplabs/particle-renderer'
import type { ParticleViewport } from './particleViewport'
import { createEffect, createSignal, onCleanup, untrack } from '@solidjs/signals'
import type { Accessor } from '@solidjs/signals'
import type { FrameLoop } from '@salplabs/pyrosome/orbit'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '@salplabs/particle-renderer/core'
import type { ParticleBounds, ParticleRuntime } from '@salplabs/particle-renderer'
import type { Box3, Group, Scene, GridHelper, AxesHelper } from '@salplabs/scene'
import type { ViewportOrbit } from '@salplabs/model-viewer/orbit'
import type { PreviewCameraView } from '~/workbench/preview/previewContracts'
import type { ParticleEffectInstance } from '@salplabs/particle-renderer'
import { watchPreviewColorMode } from '~/workbench/preview/previewColorMode'
import { createParticlePicking } from './particlePicking'
import { attachParticleStageInput } from './particleStageInput'
import {
  createParticleGuides,
  disposeParticleGuides,
  highlightParticleHandle
} from '../particleStageGuides'
import { resolvePreviewColorMode } from '~/workbench/preview/previewColorMode'
import type { ParticlePreviewSettings } from '../types'
import type {
  CameraSnapshot,
  ParticlePreviewPanelProps,
  ThreeModule,
  ViewportOrbitModule
} from './particlePreviewContracts'

const HALF_FOV_TANGENT = Math.tan((70 * Math.PI) / 360)

type Viewport = {
  renderer: ParticleViewport
  threeModule: ThreeModule
  controls: ViewportOrbit
  scene: Scene
  attachmentGroup: Group
  gridHelper: GridHelper
  axesHelper: AxesHelper
}

export function createParticlePreviewCamera(
  props: ParticlePreviewPanelProps,
  previewSettings: Accessor<ParticlePreviewSettings>,
  runtime: Accessor<ParticleRuntime | null>,
  savedCamera: () => CameraSnapshot | null
) {
  let current: Viewport | null = null
  let cameraSnapshot: CameraSnapshot | null = null
  let emitterGizmo: Group | null = null
  let hoveredHandle: string | null = null
  const [canvasHostRef, setCanvasHostRef] = createSignal<HTMLElement | null>(null)
  const [canvasRef, setCanvasRef] = createSignal<HTMLCanvasElement | null>(null)
  const [cameraView, writeCameraView] = createSignal<PreviewCameraView>('perspective')
  const [projection, writeProjection] = createSignal<'perspective' | 'orthographic'>('perspective')
  const [cameraQuaternion, setCameraQuaternion] = createSignal<[number, number, number, number]>([
    0, 0, 0, 1
  ])
  let resizeObserver: ResizeObserver | null = null
  let frames: FrameLoop | null = null
  let isFrameRequested = false
  const requestFrame = () => {
    isFrameRequested = true
    frames?.request()
  }
  function replaceCanvas(): HTMLCanvasElement | null {
    const host = canvasHostRef()
    if (!host) return null
    const canvas = document.createElement('canvas')
    canvas.className = 'block h-full w-full min-h-0'
    host.replaceChildren(canvas)
    setCanvasRef(canvas)
    return canvas
  }

  function canvasSize() {
    const rect = canvasHostRef()?.getBoundingClientRect()
    return {
      width: Math.max(1, Math.floor(rect?.width ?? 480)),
      height: Math.max(1, Math.floor(rect?.height ?? 360))
    }
  }

  /** The instance the studio shows: the file's own, or a linked effect's oldest. */
  function shownEffect(): ParticleEffectInstance | null {
    const effects = runtime()?.effects
    if (effects)
      for (const effect of effects) if (!props.part || effect.path === props.part) return effect
    return null
  }

  function applyVisibility() {
    const active = runtime()
    if (!active || !props.isShown) return
    for (const effect of active.effects)
      effect.hidden = props.isShown(effect.path ?? props.path) === false
  }

  const picking = createParticlePicking({
    three: () => current?.threeModule ?? null,
    scene: () => current?.scene ?? null,
    camera: () => current?.controls.object ?? null,
    host: canvasHostRef,
    effect: shownEffect,
    picked: () => props.picked ?? null,
    path: () => props.pickedPath ?? null
  })

  function captureCameraSnapshot() {
    if (!current) return
    const { controls } = current
    const camera = controls.object
    const orthographic = 'top' in camera ? camera : null
    const distance = Math.max(1, camera.position.distanceTo(controls.target))
    cameraSnapshot = {
      path: props.path,
      position: [camera.position.x, camera.position.y, camera.position.z],
      target: [controls.target.x, controls.target.y, controls.target.z],
      view: cameraView(),
      up: camera.up.toArray() as [number, number, number],
      projection: orthographic ? 'orthographic' : 'perspective',
      zoom: orthographic
        ? (orthographic.zoom * distance * HALF_FOV_TANGENT) / orthographic.top
        : camera.zoom
    }
  }

  function resize() {
    if (!current) return
    const { renderer, controls } = current
    const camera = controls.object
    const { width, height } = canvasSize()
    renderer.setSize(width, height)
    if ('aspect' in camera) camera.aspect = width / height
    else {
      const halfHeight = (camera.top - camera.bottom) / 2
      camera.left = (-halfHeight * width) / height
      camera.right = (halfHeight * width) / height
    }
    camera.updateProjectionMatrix()
    // Resizing clears the canvas, so draw before this frame is shown.
    frames?.drawImmediately()
  }

  function setProjection(value: 'perspective' | 'orthographic') {
    writeProjection(value)
    if (!current) return
    const { controls, threeModule } = current
    const previous = controls.object
    if ((value === 'perspective') === 'aspect' in previous) return
    const { width, height } = canvasSize()
    const distance = Math.max(1, previous.position.distanceTo(controls.target))
    const halfHeight = distance * HALF_FOV_TANGENT
    const camera =
      value === 'perspective'
        ? new threeModule.PerspectiveCamera(70, width / height, 0.01, 2000)
        : new threeModule.OrthographicCamera(
            (-halfHeight * width) / height,
            (halfHeight * width) / height,
            halfHeight,
            -halfHeight,
            0.01,
            2000
          )
    camera.position.copy(previous.position)
    camera.up.copy(previous.up)
    camera.quaternion.copy(previous.quaternion)
    if ('top' in previous && value === 'perspective') {
      const distance = (previous.top - previous.bottom) / (2 * previous.zoom * HALF_FOV_TANGENT)
      camera.position
        .copy(controls.target)
        .add(previous.position.clone().sub(controls.target).normalize().multiplyScalar(distance))
    }
    controls.object = camera
    camera.updateProjectionMatrix()
    runtime()?.setCamera(camera)
    requestFrame()
  }

  function setCameraView(view: PreviewCameraView) {
    const requested = view === 'side' ? 'right' : view
    writeCameraView(requested)
    setProjection(view === 'perspective' ? 'perspective' : 'orthographic')
    if (!current) return
    const { controls, threeModule } = current
    const camera = controls.object
    const distance = Math.max(
      BEDROCK_MODEL_UNITS_PER_BLOCK,
      camera.position.distanceTo(controls.target)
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
    camera.up.set(0, 1, 0)
    if (view === 'top' || view === 'bottom') camera.up.set(0, 0, view === 'top' ? -1 : 1)
    camera.position
      .copy(controls.target)
      .add(new threeModule.Vector3(...direction[requested]!).normalize().multiplyScalar(distance))
    controls.update()
  }

  /** Frame what the effect covers over its whole run, or only the particles alive now. */
  function frameAll(covered?: ParticleBounds | null, beside?: Box3 | null) {
    if (!current) return
    const { controls, threeModule } = current
    const camera = controls.object
    const bounds = new threeModule.Box3()
    if (covered) {
      bounds.min.set(...covered.min)
      bounds.max.set(...covered.max)
    }
    const effects = !covered && runtime()?.effects
    if (effects)
      for (const effect of effects) {
        const batch = effect.billboardBatch
        if (batch) expandBillboardBounds(bounds, batch.stream, batch.count, batch.centersOnly)
      }
    if (beside) bounds.union(beside)
    if (bounds.isEmpty())
      bounds.setFromCenterAndSize(new threeModule.Vector3(), new threeModule.Vector3(32, 32, 32))
    const center = bounds.getCenter(new threeModule.Vector3())
    const radius = Math.max(8, bounds.getSize(new threeModule.Vector3()).length() / 2)
    const direction = camera.position.clone().sub(controls.target).normalize()
    controls.target.copy(center)
    camera.position
      .copy(center)
      .addScaledVector(direction, (radius / Math.sin((70 * Math.PI) / 360)) * 1.25)
    if (!('aspect' in camera)) {
      const { width, height } = canvasSize()
      camera.top = radius * 1.25
      camera.bottom = -camera.top
      camera.left = (-camera.top * width) / height
      camera.right = -camera.left
      camera.zoom = 1
    }
    camera.updateProjectionMatrix()
    controls.update()
  }

  function toggleProjection() {
    setProjection(projection() === 'perspective' ? 'orthographic' : 'perspective')
  }
  /** Rebuild the guides; they follow the attachment like the emitter does. */
  function syncEmitterGizmo() {
    disposeParticleGuides(emitterGizmo)
    emitterGizmo = null
    requestFrame()
    const guides = props.guides
    if (!current || !guides || !previewSettings().showEmitterShape) return
    emitterGizmo = createParticleGuides(
      current.threeModule,
      guides,
      resolvePreviewColorMode(),
      window.matchMedia?.('(pointer: coarse)').matches ? 'finger' : 'mouse'
    )
    // Dragging a handle changes the guides with every move.
    highlightParticleHandle(emitterGizmo, hoveredHandle)
    current.attachmentGroup.add(emitterGizmo)
    // The pointer may look for a handle before the next frame places them.
    emitterGizmo.updateWorldMatrix(true, true)
  }

  const getCamera = () => {
    captureCameraSnapshot()
    return cameraSnapshot
  }
  createEffect(
    () => [props.guides, previewSettings().showEmitterShape] as const,
    () => untrack(syncEmitterGizmo),
    { defer: true }
  )
  onCleanup(watchPreviewColorMode(() => untrack(syncEmitterGizmo)))
  // Handles are dragged on the canvas host; the guides hold the targets.
  createEffect(
    () => canvasHostRef(),
    host => {
      if (!host) return
      return attachParticleStageInput(host, {
        three: () => current?.threeModule ?? null,
        camera: () => current?.controls.object ?? null,
        gizmo: () => emitterGizmo,
        guides: () => props.guides,
        onHover: id => {
          hoveredHandle = id
          if (!emitterGizmo) return
          highlightParticleHandle(emitterGizmo, id)
          requestFrame()
        },
        pickAt: picking.pickAt,
        get onPick() {
          return props.onPick
        },
        get onHandle() {
          return props.onHandle
        },
        setOrbit: enabled => {
          if (current) current.controls.enabled = enabled
        }
      })
    }
  )
  createEffect(
    () => [previewSettings().showGrid, previewSettings().showAxes] as const,
    ([grid, axes]) => {
      if (current) current.gridHelper.visible = grid
      if (current) current.axesHelper.visible = axes
      requestFrame()
    },
    { defer: true }
  )

  function attach(
    renderer: ParticleViewport,
    canvas: HTMLCanvasElement,
    three: ThreeModule,
    controlsModule: ViewportOrbitModule,
    { width, height }: ReturnType<typeof canvasSize>
  ) {
    const lastCamera = cameraSnapshot ?? savedCamera()
    const saved = lastCamera?.path === props.path ? lastCamera : null
    try {
      renderer.setSize(width, height)
      const scene = new three.Scene()
      const gridHelper = new three.GridHelper(
        10 * BEDROCK_MODEL_UNITS_PER_BLOCK,
        20,
        0x64748b,
        0x334155
      )
      gridHelper.visible = previewSettings().showGrid
      scene.add(gridHelper)
      const axesHelper = new three.AxesHelper(BEDROCK_MODEL_UNITS_PER_BLOCK)
      axesHelper.visible = previewSettings().showAxes
      scene.add(axesHelper)
      const attachmentGroup = new three.Group()
      scene.add(attachmentGroup)
      const camera = new three.PerspectiveCamera(70, width / height, 0.01, 2000)
      if (saved) {
        camera.position.set(...saved.position)
        camera.up.set(...saved.up)
        writeCameraView(saved.view)
      } else {
        camera.position.set(
          4 * BEDROCK_MODEL_UNITS_PER_BLOCK,
          2 * BEDROCK_MODEL_UNITS_PER_BLOCK,
          4 * BEDROCK_MODEL_UNITS_PER_BLOCK
        )
      }
      const controls = new controlsModule.ViewportOrbit(camera, canvas, requestFrame)
      if (saved) controls.target.set(...saved.target)
      else controls.target.set(0, 0, 0)
      camera.lookAt(controls.target)

      current = {
        renderer,
        threeModule: three,
        controls,
        scene,
        gridHelper,
        axesHelper,
        attachmentGroup
      }
    } catch (error) {
      renderer.dispose()
      throw error
    }
    const { controls } = current
    const requestedView = cameraView()
    setProjection(saved?.projection ?? projection())
    if (!saved) setCameraView(requestedView)
    else {
      controls.object.zoom = saved.zoom
      controls.object.updateProjectionMatrix()
    }
  }

  function stopFrames() {
    frames?.dispose()
    frames = null
  }
  function release() {
    resizeObserver?.disconnect()
    resizeObserver = null
    disposeParticleGuides(emitterGizmo)
    emitterGizmo = null
    current?.renderer.dispose()
    current?.controls.dispose()
    current = null
    picking.reset()
  }

  return {
    canvasHostRef,
    setCanvasHostRef,
    canvasRef,
    replaceCanvas,
    canvasSize,
    attach,
    release,
    get current() {
      return current
    },
    getCamera,
    cameraView,
    projection,
    setProjection,
    setCameraView,
    frameAll,
    toggleProjection,
    cameraQuaternion,
    setCameraQuaternion,
    syncEmitterGizmo,
    marker: picking.marker,
    requestFrame,
    stopFrames,
    get requested() {
      return isFrameRequested
    },
    follow(scene: Scene, seconds: number) {
      isFrameRequested = false
      props.entity?.follow(scene, seconds)
      applyVisibility()
      picking.follow()
    },
    startFrames(loop: FrameLoop) {
      frames = loop
      resizeObserver?.disconnect()
      const host = canvasHostRef()
      if (host && typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(resize)
        resizeObserver.observe(host)
      }
    }
  }
}

export type ParticlePreviewCamera = ReturnType<typeof createParticlePreviewCamera>

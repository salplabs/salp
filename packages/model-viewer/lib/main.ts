import {
  AmbientLight,
  Box3,
  BoxHelper,
  BoxGeometry,
  BufferGeometry,
  CircleGeometry,
  Color,
  DoubleSide,
  EdgesGeometry,
  GridHelper,
  Group,
  LineBasicMaterial,
  LineSegments,
  Material,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  Raycaster,
  Scene,
  WebGLRenderTarget,
  SRGBColorSpace,
  Sphere,
  SphereGeometry,
  Vector2,
  Vector3
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import { configureBedrockTransformHandles } from './bedrockTransformHandles'
import {
  Model,
  type EntityPassRequest,
  type GeometryPass,
  type ModelMaterialContext
} from './Model'
import type { EntityTextureTintLayers } from './entityTextureMaterial'
import type { IGeoSchema } from './Schema/Model'
import type { ISingleAnimation } from './Schema/Animation'
import type { EntityState } from './Animations/entityState'
import type { GeometryChange } from './three'
import type { Mat4 } from './core/types'
import type { ClipScenario, EntityScenario } from './Animations/entityRuntime'
import { ViewportRenderer } from './three/viewportRenderer'
import { closestLineParameter, ResizeHandles, type ResizeHandle } from './three/resizeHandles'
import { GpuPicker } from './three/gpuPicker'
import {
  BEDROCK_MODEL_UNITS_PER_BLOCK,
  type ParticleDocument
} from '@salpland/particle-renderer/core'
import type { ParticleRuntime } from '@salpland/particle-renderer/three'
import type { AnimationEventCallbacks } from './Animations/Animator'

export type { EntityTextureTintLayers } from './entityTextureMaterial'
export type { ISingleAnimation } from './Schema/Animation'
export type { EntityPassRequest, GeometryPass } from './Model'
import type { AnimationSoundPlayer, EffectLayer } from './Animations/Animator'
export type {
  AnimationEventCallbacks,
  AnimationSoundPlayer,
  EffectLayer
} from './Animations/Animator'

export type ModelViewerAnimationState = {
  id: string | null
  playing: boolean
  time: number
  length: number
  loop: boolean
  recentSounds?: string[]
  recentParticles?: string[]
  recentTimeline?: string[]
  /** Clips currently contributing to the additive stack. */
  playingIds: string[]
  /** Stacked clips frozen by pause or hold_on_last_frame. */
  pausedIds: string[]
}

export type ModelViewerColorMode = 'dark' | 'light'

// Keep editor helpers aligned with the IDE's primary color (orange).
const EDITOR_PRIMARY_COLOR = 0xf97316

export interface IOptions {
  antialias?: boolean
  /** Upper bound for device pixel ratio. Defaults to 2. */
  maxPixelRatio?: number
  width?: number
  height?: number
  /** Viewport chrome (background + ground grid). Defaults to light. */
  colorMode?: ModelViewerColorMode
  /** Let the host element provide the viewport background through CSS. */
  transparentBackground?: boolean
  /**
   * Draw through the window's shared WebGL renderer, copying frames onto this
   * canvas (default), so many viewports never exhaust the browser's contexts.
   */
  shareRenderer?: boolean
  /** Optional attachable material/texture aliases resolved by the host. */
  materialContext?: ModelMaterialContext
  /** Runs after each frame. What the entity runtime holds only changes along with one. */
  onRender?: () => void
}

/** Blockbench-like preview chrome. */
const VIEWPORT_THEME: Record<
  ModelViewerColorMode,
  { background: number; gridCenter: number; grid: number }
> = {
  dark: { background: 0x1b1b1b, gridCenter: 0x5c5c5c, grid: 0x3a3a3a },
  light: { background: 0xffffff, gridCenter: 0xb0b0b0, grid: 0xd8d8d8 }
}

export type ModelViewerHit = {
  bone: string
  cube: number | null
  locator?: string | null
  face?: string | null
}
export type ModelViewerSelection = {
  bone: string
  cube: number | null
  locator?: string | null
  face?: string | null
}
export type ModelViewerEditMode = 'orbit' | 'move' | 'rotate' | 'scale' | 'pivot'
export type ModelViewerTransformMode = 'move' | 'rotate' | 'scale'
export type ModelViewerTransform = {
  selection: ModelViewerSelection
  mode: ModelViewerTransformMode
  position: [number, number, number]
  rotation: [number, number, number]
  scale: [number, number, number]
  /** A face handle's drag: the cube grows (or shrinks) on that side only, by `amount` pixels. */
  resize?: { axis: 0 | 1 | 2; side: 1 | -1; amount: number }
}

export type ModelViewerSnap = {
  enabled: boolean
  translation: number
  rotation: number
  scale: number
}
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
export type ModelViewerTransformSpace = 'local' | 'world'
export type ModelViewerDisplayOptions = {
  /** Ground grid and north marker. */
  grid: boolean
  /** Skinned edge overlay of every visible face. */
  wireframe: boolean
}
export type ModelViewerCameraState = {
  /** Camera orientation in viewer space (x, y, z, w). */
  quaternion: [number, number, number, number]
  projection: ModelViewerProjection
}

/**
 * Camera offset direction from the orbit target for each named view. Bedrock
 * entities face north (-Z), so Front looks at the model from -Z and Right
 * looks at the entity's right-hand side (+X in the viewer basis).
 */
const CAMERA_VIEW_DIRECTIONS: Record<
  Exclude<ModelViewerCameraView, 'side'>,
  [number, number, number]
> = {
  perspective: [-1, 0.8, -1],
  front: [0, 0, -1],
  back: [0, 0, 1],
  right: [1, 0, 0],
  left: [-1, 0, 0],
  // A tiny horizontal offset keeps OrbitControls off its polar singularity
  // and makes the screen-up direction deterministic (front at the top).
  top: [0, 1, 1e-4],
  bottom: [0, -1, 1e-4]
}

const CAMERA_TWEEN_MS = 180
const SELECTION_OUTLINE_COLOR = 0xffd166
const HOVER_OUTLINE_COLOR = 0xffffff

/** Read-only coordinate annotations authored in Bedrock entity space. */
export type ModelPreviewOverlay = {
  id: string
  label?: string
  sourcePointer?: string
  color: number
  opacity?: number
} & (
  | { kind: 'box'; position: [number, number, number]; size: [number, number, number] }
  | { kind: 'point'; position: [number, number, number]; radius?: number }
  | { kind: 'line'; start: [number, number, number]; end: [number, number, number] }
)

export type ModelPreviewOverlayBounds = {
  min: [number, number, number]
  max: [number, number, number]
}

function overlayPosition(value: [number, number, number]): [number, number, number] {
  return value.map(component => component * BEDROCK_MODEL_UNITS_PER_BLOCK) as [
    number,
    number,
    number
  ]
}

function overlaySize(value: [number, number, number]): [number, number, number] {
  return value.map(component => component * BEDROCK_MODEL_UNITS_PER_BLOCK) as [
    number,
    number,
    number
  ]
}

/** Calculate the model-viewer-space bounds used to frame read-only annotations. */
export function modelPreviewOverlayBounds(
  overlays: readonly ModelPreviewOverlay[]
): ModelPreviewOverlayBounds | null {
  if (overlays.length === 0) return null
  const min: [number, number, number] = [Infinity, Infinity, Infinity]
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
  const include = (point: [number, number, number]) => {
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis]!, point[axis]!)
      max[axis] = Math.max(max[axis]!, point[axis]!)
    }
  }
  for (const overlay of overlays) {
    if (overlay.kind === 'box') {
      const position = overlayPosition(overlay.position)
      const half = overlaySize(overlay.size).map(value => Math.abs(value) / 2) as [
        number,
        number,
        number
      ]
      include(position.map((value, axis) => value - half[axis]!) as [number, number, number])
      include(position.map((value, axis) => value + half[axis]!) as [number, number, number])
    } else if (overlay.kind === 'point') {
      const position = overlayPosition(overlay.position)
      const radius =
        Math.max(0.04, Math.abs(overlay.radius ?? 0.12)) * BEDROCK_MODEL_UNITS_PER_BLOCK
      include(position.map(value => value - radius) as [number, number, number])
      include(position.map(value => value + radius) as [number, number, number])
    } else {
      include(overlayPosition(overlay.start))
      include(overlayPosition(overlay.end))
    }
  }
  return Number.isFinite(min[0]) ? { min, max } : null
}
type OnionSkinOptions = {
  animationId: string
  layers: { time: number; color?: number; opacity?: number }[]
  /** When set, only outline meshes under these bone pivots. */
  bones?: string[] | null
}
type ModelViewerViewport = {
  projection: ModelViewerProjection
  position: [number, number, number]
  rotation: [number, number, number]
  up: [number, number, number]
  target: [number, number, number]
  zoom: number
}

type TransformControlHandleGroup = { children?: Object3D[] }
type TransformControlsInternals = {
  _gizmo?: {
    gizmo?: Record<string, TransformControlHandleGroup>
    helper?: Record<string, TransformControlHandleGroup>
  }
}

/**
 * Three's TransformControls creates its handle materials internally and does
 * not expose a material hook. Configure only the visible handle groups that
 * need two-sided rendering; do not walk the whole control or model scene.
 */
function makeTransformControlHandlesDoubleSided(controls: TransformControls) {
  const gizmo = (controls as unknown as TransformControlsInternals)._gizmo
  if (!gizmo) return
  for (const family of [gizmo.gizmo, gizmo.helper]) {
    for (const mode of ['translate', 'rotate', 'scale']) {
      for (const handle of family?.[mode]?.children ?? []) {
        const material = (handle as Object3D & { material?: Material | Material[] }).material
        if (!material) continue
        for (const entry of Array.isArray(material) ? material : [material]) {
          entry.side = DoubleSide
          entry.needsUpdate = true
        }
      }
    }
  }
}

/**
 * Line material for edges drawn on top of their own faces. Lines and the
 * triangles they outline share depth, so a plain depth test z-fights; a small
 * clip-space bias toward the camera keeps visible edges while hidden ones
 * stay occluded.
 */
function createDepthBiasedLineMaterial(color: number, opacity: number) {
  const material = new LineBasicMaterial({ color, transparent: true, opacity })
  material.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader.replace(
      '#include <project_vertex>',
      '#include <project_vertex>\n\tgl_Position.z -= 0.0002 * gl_Position.w;'
    )
  }
  material.customProgramCacheKey = () => 'depth-biased-line'
  return material
}

function sameSelection(
  a: ModelViewerSelection | null | undefined,
  b: ModelViewerSelection | null | undefined
): boolean {
  if (!a || !b) return a === b
  return (
    a.bone === b.bone &&
    a.cube === b.cube &&
    (a.locator ?? null) === (b.locator ?? null) &&
    (a.face ?? null) === (b.face ?? null)
  )
}

function setCameraAspect(camera: PerspectiveCamera | OrthographicCamera, aspect: number) {
  if (camera instanceof PerspectiveCamera) camera.aspect = aspect
  else {
    camera.left = -aspect
    camera.right = aspect
    camera.top = 1
    camera.bottom = -1
  }
  camera.updateProjectionMatrix()
}

export class ModelEditorViewport {
  protected renderer: ViewportRenderer
  protected model: Model
  protected scene: Scene
  protected camera: PerspectiveCamera | OrthographicCamera
  protected readonly perspectiveCamera: PerspectiveCamera
  protected readonly orthographicCamera: OrthographicCamera
  protected projection: ModelViewerProjection = 'perspective'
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
  protected displayOptions: ModelViewerDisplayOptions = { grid: true, wireframe: false }
  /** Holds the model; an item display transform moves it, never the model itself. */
  protected readonly modelStage = new Group()
  /** The item display shown, its one-block frame and the camera to return to. */
  protected itemDisplay: {
    key: string
    frame: LineSegments
    viewport: ModelViewerViewport
  } | null = null
  protected transformSpace: ModelViewerTransformSpace = 'local'
  protected wireframeOverlay: Mesh | null = null
  protected readonly wireframeMaterial = createDepthBiasedLineMaterial(0x9ca3af, 0.7)
  /** Oriented outline of the selected bone subtree / extra selections. */
  protected selectionOverlay: Mesh | null = null
  protected readonly selectionOverlayMaterial = new LineBasicMaterial({
    color: SELECTION_OUTLINE_COLOR,
    transparent: true,
    opacity: 0.95,
    depthTest: false,
    depthWrite: false
  })
  /** Edge outline parented to the selected cube's gizmo proxy so it follows drags. */
  protected cubeOutline: LineSegments | null = null
  protected extraSelections: ModelViewerSelection[] = []
  protected hoverOverlay: Mesh | null = null
  protected readonly hoverOverlayMaterial = new LineBasicMaterial({
    color: HOVER_OUTLINE_COLOR,
    transparent: true,
    opacity: 0.6,
    depthTest: false,
    depthWrite: false
  })
  protected hoverEnabled = false
  protected hoverKey: string | null = null
  /** Bones a panel points at (a render controller rule's matches). */
  protected highlightOverlay: Mesh | null = null
  protected highlightKey = ''
  protected hoverPointer: { x: number; y: number } | null = null
  protected hoverFrame: number | null = null
  protected onHover?: (hit: ModelViewerHit | null) => void
  protected renderingRequested = false
  protected controls: OrbitControls
  protected transformControls: TransformControls
  protected selectionHelper?: BoxHelper
  protected pivotMarker?: Mesh
  protected pivotMarkerTarget?: Object3D
  /** Temporary, non-rendered target used to edit a pivot without moving geometry. */
  protected pivotControl?: Group
  protected snapEnabled = false
  protected scaleSnapStep = 0.1
  protected editMode: ModelViewerEditMode = 'orbit'
  protected editSelection: ModelViewerSelection | null = null
  protected transformStart: {
    position: [number, number, number]
    rotation: [number, number, number]
    scale: [number, number, number]
  } | null = null
  /**
   * Kept through the browser's subsequent click event so the Vue viewport can
   * distinguish a gizmo click from a click on the model behind it.
   */
  protected transformInteractionPending = false
  protected transformInteractionClearTimer: ReturnType<typeof setTimeout> | null = null
  protected onTransformEnd?: (transform: ModelViewerTransform) => void
  protected raycaster = new Raycaster()
  protected readonly picker = new GpuPicker()
  protected pointer = new Vector2()
  protected disposed = false
  private textureRequestGeneration = 0
  private modelUpdateQueue: Promise<void> = Promise.resolve()
  /** Session-only bone visibility from the editor outliner. */
  protected hiddenBones = new Set<string>()
  /** The previewed entity's resting state: in-game pose and part visibility. */
  protected entityState: EntityState | null = null
  /** The loaded geometry's format version; legacy formats read bind poses differently. */
  protected geometryFormat: string | null = null
  protected onionGroup: Group | null = null
  /** The onion skin shown, to draw it again under another scenario. */
  protected onionSkin: OnionSkinOptions | null = null
  protected onionMaterials: LineBasicMaterial[] = []
  protected groundGrid: Group | null = null
  protected coordinateOverlayGroup: Group | null = null
  protected colorMode: ModelViewerColorMode = 'light'
  protected transparentBackground: boolean
  /** Cap continuous rendering (RAF can run unbounded without vsync). */
  protected readonly targetFrameMs = 1000 / 60
  protected lastRenderTime = 0
  protected rafId: number | null = null
  protected readonly onWindowResize = () => this.onResize()
  protected readonly ownsWindowSize: boolean
  protected readonly onControlsChange = () => {
    this.requestRendering()
    this.notifyCameraListeners()
  }
  protected readonly onControlsStart = () => {
    this.cameraTween = null
  }
  protected readonly onCanvasPointerMove = (event: PointerEvent) => {
    this.hoverResizeHandle(event)
    if (!this.hoverEnabled) return
    // Skip picking while orbiting/dragging; the hover target is meaningless then.
    if (event.buttons !== 0 || this.transformControls.dragging) {
      this.setHoverHit(null)
      return
    }
    this.hoverPointer = { x: event.clientX, y: event.clientY }
    if (this.hoverFrame !== null) return
    this.hoverFrame = requestAnimationFrame(() => {
      this.hoverFrame = null
      const pointer = this.hoverPointer
      if (!pointer || this.disposed) return
      this.setHoverHit(this.pick(pointer.x, pointer.y))
    })
  }
  protected readonly onCanvasPointerLeave = () => {
    if (!this.resizeDrag && this.resizeHandles?.setHovered(null)) this.requestRendering()
    this.hoverPointer = null
    this.setHoverHit(null)
  }
  public readonly loadedModel: Promise<void>

  constructor(
    protected canvasElement: HTMLCanvasElement,
    modelData: IGeoSchema,
    protected texturePath: string,
    protected options: IOptions
  ) {
    this.transparentBackground = options.transparentBackground ?? false
    this.ownsWindowSize = options.width == null || options.height == null
    this.renderer = new ViewportRenderer(canvasElement, {
      antialias: options.antialias ?? false,
      alpha: this.transparentBackground,
      share: options.shareRenderer ?? true
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, options.maxPixelRatio ?? 2))
    this.perspectiveCamera = new PerspectiveCamera(70, 2, 0.1, 1000)
    this.perspectiveCamera.position.set(-20, 20, -20)
    this.perspectiveCamera.updateProjectionMatrix()
    // Negative near keeps geometry behind the eye visible while ortho zoom
    // changes only the frustum, never the camera distance.
    this.orthographicCamera = new OrthographicCamera(-1, 1, 1, -1, -5000, 5000)
    this.camera = this.perspectiveCamera
    this.controls = new OrbitControls(this.camera, canvasElement)
    this.scene = new Scene()
    this.scene.matrixWorldAutoUpdate = false
    this.scene.add(new AmbientLight(0xffffff))
    this.model = new Model(modelData, texturePath, options.materialContext)
    this.modelStage.name = '#model-stage'
    this.modelStage.matrixAutoUpdate = false
    this.modelStage.add(this.model.getGroup())
    this.scene.add(this.modelStage)
    this.setColorMode(options.colorMode ?? 'light')
    this.transformControls = new TransformControls(this.camera, canvasElement)
    makeTransformControlHandlesDoubleSided(this.transformControls)
    configureBedrockTransformHandles(this.transformControls)
    this.transformControls.addEventListener('change', () => {
      this.applyScaleGridSnap()
      this.selectionHelper?.update()
      this.requestRendering()
    })
    this.transformControls.addEventListener('objectChange', () => {
      this.setHoverHit(null)
      if (this.dragging) this.scheduleLiveTransform()
    })
    // TransformControls dispatches mouseDown/mouseUp. Listening
    // to these events keeps OrbitControls out of the way while an axis handle is
    // active and lets the UI consume the following click as a gizmo interaction.
    this.transformControls.addEventListener('mouseDown', () => {
      this.transformInteractionPending = true
      if (this.transformInteractionClearTimer !== null) {
        clearTimeout(this.transformInteractionClearTimer)
        this.transformInteractionClearTimer = null
      }
      this.controls.enabled = false
      this.captureTransformStart()
      this.dragging = true
    })
    this.transformControls.addEventListener('mouseUp', () => {
      this.controls.enabled = true
      this.dragging = false
      this.cancelLiveTransform()
      this.commitTransform()
      // `click` follows pointerup synchronously. Clear after that so a drag
      // which does not produce a click cannot suppress the next model click.
      this.transformInteractionClearTimer = setTimeout(() => {
        this.transformInteractionPending = false
        this.transformInteractionClearTimer = null
      }, 0)
    })
    this.scene.add(this.transformControls.getHelper())

    if (this.ownsWindowSize) window.addEventListener('resize', this.onWindowResize)
    this.controls.addEventListener('change', this.onControlsChange)
    // Any manual orbit/pan/zoom cancels a running view transition.
    this.controls.addEventListener('start', this.onControlsStart)
    canvasElement.addEventListener('pointerdown', this.onResizePointerDown, true)
    canvasElement.addEventListener('pointermove', this.onCanvasPointerMove)
    canvasElement.addEventListener('pointerleave', this.onCanvasPointerLeave)

    this.onResize()
    this.loadedModel = this.model.create().then(() => this.requestRendering())
  }

  protected get width() {
    return this.options.width ?? window.innerWidth
  }
  protected get height() {
    return this.options.height ?? window.innerHeight
  }

  protected render(checkShouldTick = true) {
    if (this.disposed) return
    this.rafId = null
    const now = performance.now()

    // Drop excess frames when the display/compositor does not vsync RAF.
    const elapsedSeconds =
      this.lastRenderTime > 0 ? Math.max(0, (now - this.lastRenderTime) / 1000) : 0
    if (this.lastRenderTime > 0 && now - this.lastRenderTime < this.targetFrameMs) {
      this.renderingRequested = false
      this.scheduleRenderLoop()
      return
    }
    this.lastRenderTime = now

    this.stepCameraTween(now)
    this.controls.update()
    if (checkShouldTick && this.model.shouldTick) this.model.tick(elapsedSeconds)
    const particleRuntimes = this.particleRuntimes()
    if (particleRuntimes.length) {
      // Refresh billboard orientation for immediate seek renders too. Those
      // renders skip the normal clock advance, but particles still need the
      // current camera and the final sampled attachment matrices.
      this.scene.updateMatrixWorld(true)
      const { entityParticleRuntime } = this.model.animator
      for (const particleRuntime of particleRuntimes) {
        // A rewound entity holds its particles at the moment it shows.
        const advancing =
          checkShouldTick && !(particleRuntime === entityParticleRuntime && this.model.isRewound)
        particleRuntime.setCamera(this.camera, !advancing)
        if (advancing) particleRuntime.advance(elapsedSeconds)
      }
    }
    // One explicit world-matrix pass per frame; the renderer's own automatic
    // pass is disabled because it would walk the whole scene graph again.
    this.scene.updateMatrixWorld(true)
    this.updatePivotMarker()
    this.resizeHandles?.updateScale(this.camera)
    this.renderer.render(this.scene, this.camera)
    this.options.onRender?.()
    this.renderingRequested = false

    if (this.needsContinuousRendering()) this.scheduleRenderLoop()
    else this.lastRenderTime = 0 // An idle viewport has no running clock to catch up.
  }

  protected needsContinuousRendering() {
    return (
      this.model.shouldTick ||
      this.cameraTween !== null ||
      this.particleRuntimes().some(runtime => runtime.effects.size > 0)
    )
  }

  /** The editor's particle runtime and the entity layer's, whichever are attached. */
  protected particleRuntimes(): ParticleRuntime[] {
    const { particleRuntime, entityParticleRuntime } = this.model.animator
    return [particleRuntime, entityParticleRuntime].filter(
      (runtime): runtime is ParticleRuntime => runtime !== undefined
    )
  }

  /** Schedule the next capped RAF tick (no-op if one is already pending). */
  protected scheduleRenderLoop() {
    if (this.disposed || this.renderingRequested) return
    this.renderingRequested = true
    this.rafId = requestAnimationFrame(() => this.render())
  }

  requestRendering(immediate = false) {
    if (this.disposed) return
    if (immediate) {
      // Scrub / pose updates already sampled bones; still paint now, then
      // resume the capped loop without advancing the animation clock twice.
      if (this.rafId != null) cancelAnimationFrame(this.rafId)
      this.rafId = null
      this.renderingRequested = false
      this.render(false)
      return
    }
    this.scheduleRenderLoop()
  }
  protected onResize() {
    if (this.disposed) return
    this.renderer.setSize(this.width, this.height)
    this.updateCameraAspect()
    this.positionCamera()
    this.requestRendering()
  }

  protected updateCameraAspect() {
    const aspect = this.width / Math.max(1, this.height)
    setCameraAspect(this.perspectiveCamera, aspect)
    setCameraAspect(this.orthographicCamera, aspect)
  }

  /**
   * Update the drawing buffer to match a new container size.
   * Does not reset the orbit camera (unlike window resize).
   */
  setSize(width: number, height: number) {
    if (this.disposed) return
    this.options.width = Math.max(1, width)
    this.options.height = Math.max(1, height)
    this.renderer.setSize(this.options.width, this.options.height)
    this.updateCameraAspect()
    this.requestRendering(true)
  }

  /** Swap texture without creating a new WebGL context. */
  async setTexture(texturePath: string) {
    if (this.disposed) return
    const request = ++this.textureRequestGeneration
    await this.enqueueModelUpdate(async () => {
      if (this.disposed || request !== this.textureRequestGeneration) return
      this.texturePath = texturePath
      await this.model.setTexture(texturePath)
      if (this.disposed || request !== this.textureRequestGeneration) return
      this.requestRendering(true)
    })
  }

  /** Replace geometry meshes in the existing scene/renderer. */
  async setModel(
    modelData: IGeoSchema,
    texturePath: string,
    materialContext?: ModelMaterialContext
  ) {
    await this.enqueueModelUpdate(async () => {
      if (this.disposed) return
      // Capture before any asynchronous model work. Model/material creation is
      // allowed to update scene bounds, but a document edit must never reframe
      // an editor camera the user has already positioned.
      const viewport = this.captureViewport()
      this.clearOnionSkin()
      this.clearModelOverlays()
      // Frames keep rendering while the new model loads; the gizmo must not
      // stay attached to an object that has left the scene.
      this.transformControls.detach()
      this.removeSelectionHelper()
      this.removePivotMarker()
      this.removePivotControl()
      const groupRotation = this.model.getGroup().rotation.clone()
      this.texturePath = texturePath
      this.options.materialContext = materialContext
      this.modelStage.remove(this.model.getGroup())
      // The effect layers belong to the viewer: the next model's clips fire into them.
      const effects = this.model.animator.takeEffects()
      this.model.dispose()
      this.model = new Model(modelData, texturePath, materialContext)
      this.model.animator.restoreEffects(effects)
      this.modelStage.add(this.model.getGroup())
      await this.model.create()
      if (this.disposed) return
      this.model.getGroup().rotation.copy(groupRotation)
      this.model.setGeometryFormat(this.geometryFormat)
      this.applyEntityRestState()
      this.applyBoneVisibility()
      this.attachEditSelection()
      this.rebuildWireframe()
      this.restoreViewport(viewport)
      this.requestRendering(true)
    })
  }

  /** Replace read-only coordinate annotations without touching model data. */
  setCoordinateOverlays(overlays: readonly ModelPreviewOverlay[]) {
    if (this.disposed) return
    this.clearCoordinateOverlays()
    if (overlays.length === 0) {
      this.requestRendering(true)
      return
    }

    const root = new Group()
    root.name = '#coordinate-overlays'
    for (const overlay of overlays) {
      if (overlay.kind === 'point') {
        const point = new Mesh(
          new SphereGeometry(
            Math.max(0.04, overlay.radius ?? 0.12) * BEDROCK_MODEL_UNITS_PER_BLOCK,
            10,
            6
          ),
          new MeshBasicMaterial({
            color: overlay.color,
            transparent: true,
            opacity: overlay.opacity ?? 0.95,
            depthTest: false,
            depthWrite: false
          })
        )
        point.position.set(...overlayPosition(overlay.position))
        point.renderOrder = 1002
        root.add(point)
        continue
      }

      const material = new LineBasicMaterial({
        color: overlay.color,
        transparent: true,
        opacity: overlay.opacity ?? 0.9,
        depthTest: false,
        depthWrite: false
      })
      if (overlay.kind === 'box') {
        const sourceGeometry = new BoxGeometry(...overlaySize(overlay.size))
        const geometry = new EdgesGeometry(sourceGeometry)
        sourceGeometry.dispose()
        const lines = new LineSegments(geometry, material)
        lines.position.set(...overlayPosition(overlay.position))
        lines.renderOrder = 1001
        root.add(lines)
        continue
      }

      const geometry = new BufferGeometry().setFromPoints([
        new Vector3(...overlayPosition(overlay.start)),
        new Vector3(...overlayPosition(overlay.end))
      ])
      const line = new LineSegments(geometry, material)
      line.renderOrder = 1001
      root.add(line)
    }
    this.coordinateOverlayGroup = root
    this.scene.add(root)
    this.requestRendering(true)
  }

  protected clearCoordinateOverlays() {
    if (!this.coordinateOverlayGroup) return
    this.scene.remove(this.coordinateOverlayGroup)
    this.coordinateOverlayGroup.traverse(object => {
      const geometry = (object as Object3D & { geometry?: { dispose: () => void } }).geometry
      geometry?.dispose()
      const material = (object as Object3D & { material?: Material | Material[] }).material
      if (!material) return
      for (const entry of Array.isArray(material) ? material : [material]) entry.dispose()
    })
    this.coordinateOverlayGroup = null
  }

  private enqueueModelUpdate(operation: () => Promise<void>): Promise<void> {
    const update = this.modelUpdateQueue.then(operation)
    this.modelUpdateQueue = update.catch(() => undefined)
    return update
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.picker.dispose()
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    if (this.ownsWindowSize) window.removeEventListener('resize', this.onWindowResize)
    this.controls.removeEventListener('change', this.onControlsChange)
    this.controls.removeEventListener('start', this.onControlsStart)
    this.canvasElement.removeEventListener('pointermove', this.onCanvasPointerMove)
    this.canvasElement.removeEventListener('pointerleave', this.onCanvasPointerLeave)
    this.canvasElement.removeEventListener('pointerdown', this.onResizePointerDown, true)
    this.endResizeDrag(false)
    this.removeResizeHandles()
    if (this.hoverFrame !== null) cancelAnimationFrame(this.hoverFrame)
    this.hoverFrame = null
    this.cameraListeners.clear()
    if (this.transformInteractionClearTimer !== null) {
      clearTimeout(this.transformInteractionClearTimer)
      this.transformInteractionClearTimer = null
    }
    this.clearOnionSkin()
    this.clearGroundGrid()
    this.removeDisplayFrame()
    this.controls.dispose()
    this.transformControls.dispose()
    this.removeSelectionHelper()
    this.removePivotMarker()
    this.removePivotControl()
    this.clearCoordinateOverlays()
    this.clearModelOverlays()
    this.wireframeMaterial.dispose()
    this.selectionOverlayMaterial.dispose()
    this.hoverOverlayMaterial.dispose()
    this.model.dispose()
    this.scene.clear()
    // Do not call forceContextLoss() — it poisons the canvas for remounts.
    this.renderer.dispose()
  }

  /**
   * Match IDE dark/light mode with a Blockbench-style ground grid and background.
   */
  setColorMode(mode: ModelViewerColorMode) {
    if (this.disposed) return
    this.colorMode = mode
    const theme = VIEWPORT_THEME[mode]
    this.scene.background = this.transparentBackground ? null : new Color(theme.background)
    this.replaceGroundGrid(theme.gridCenter, theme.grid)
    ;(this.itemDisplay?.frame.material as LineBasicMaterial | undefined)?.color.set(
      theme.gridCenter
    )
    this.requestRendering(true)
  }

  /** Apply a session-only biome tint to the model's texture materials. */
  setBiomeTint(
    color: [number, number, number] | null,
    category?: string | null,
    layers?: EntityTextureTintLayers
  ) {
    if (this.disposed) return
    this.model.setTintColor(color, category, layers)
    this.requestRendering(true)
  }

  protected replaceGroundGrid(centerColor: number, gridColor: number) {
    this.clearGroundGrid()
    const root = new Group()
    root.name = '#ground-grid'
    // 9×9 Minecraft-block grid (16u cells → 144u span).
    const grid = new GridHelper(144, 9, centerColor, gridColor)
    grid.name = '#ground-grid-lines'
    // Slightly below origin so feet/cubes at y=0 don't z-fight the grid.
    grid.position.y = -0.01
    grid.renderOrder = -2
    // Keep transforms from picking the grid.
    grid.raycast = () => {}
    root.add(grid)

    // Raw Bedrock model space uses -Z for north and +Z for south. The grid
    // spans -72..72, so keep the complete indicator beyond its north edge.
    // Moving it from +Z to -Z is a 180-degree ground-plane rotation: X must
    // rotate too or the diagonal of the N appears mirrored from the model.
    const indicatorGeometry = new BufferGeometry().setFromPoints([
      // N
      new Vector3(-3, 0, -80),
      new Vector3(-3, 0, -88),
      new Vector3(3, 0, -80),
      new Vector3(-3, 0, -88),
      new Vector3(3, 0, -80),
      new Vector3(3, 0, -88),
      // North-facing chevron above the label.
      new Vector3(-4, 0, -91),
      new Vector3(0, 0, -96),
      new Vector3(0, 0, -96),
      new Vector3(4, 0, -91)
    ])
    const indicator = new LineSegments(
      indicatorGeometry,
      new LineBasicMaterial({ color: gridColor })
    )
    indicator.name = '#ground-grid-north'
    indicator.position.y = -0.005
    indicator.renderOrder = -1
    indicator.raycast = () => {}
    root.add(indicator)

    root.visible = this.displayOptions.grid && !this.itemDisplay
    this.groundGrid = root
    this.scene.add(root)
  }

  protected clearGroundGrid() {
    if (!this.groundGrid) return
    this.scene.remove(this.groundGrid)
    this.groundGrid.traverse(object => {
      const geometry = (object as Object3D & { geometry?: BufferGeometry }).geometry
      geometry?.dispose()
      const material = (object as Object3D & { material?: Material | Material[] }).material
      if (!material) return
      for (const entry of Array.isArray(material) ? material : [material]) entry.dispose()
    })
    this.groundGrid = null
  }

  getModel() {
    return this.model
  }

  setTransformEndListener(listener: ((transform: ModelViewerTransform) => void) | undefined) {
    this.onTransformEnd = listener
  }

  /** Apply an authoritative document plus semantic dirty hints. */
  updateGeometry(next: IGeoSchema, changes: readonly GeometryChange[]): boolean {
    if (this.disposed) return false
    // A live update during a drag keeps the gizmo on what it is dragging.
    const dragging = this.dragging
    const geometry = this.model.getCompiledGeometry()
    if (!this.model.updateGeometry(next, changes, { keepSelectionProxy: dragging })) return false
    // A UV hint can add or remove a face. Only a local update keeps the compiled buffers.
    if (
      geometry !== this.model.getCompiledGeometry() ||
      changes.some(change => change.kind !== 'cube-uv')
    ) {
      this.clearOnionSkin()
      // Topology changes may replace the shared vertex buffers.
      this.setHoverHit(null)
      this.rebuildWireframe()
    }
    if (dragging) this.rebuildSelectionOverlay()
    else this.attachEditSelection()
    this.requestRendering(true)
    return true
  }

  /** Hear each step of a gizmo drag (its total so far), to show the edit live. */
  setTransformChangeListener(listener: ((transform: ModelViewerTransform) => void) | undefined) {
    this.onTransformChange = listener
  }
  protected onTransformChange?: (transform: ModelViewerTransform) => void
  /** A gizmo drag is in progress: geometry updates are live previews of it. */
  protected dragging = false
  private liveFrame: number | null = null

  /** Report the drag so far, at most once a frame. */
  protected scheduleLiveTransform() {
    if (!this.onTransformChange || this.liveFrame !== null) return
    this.liveFrame = requestAnimationFrame(() => {
      this.liveFrame = null
      if (!this.dragging) return
      const transform = this.currentTransform()
      if (transform) this.onTransformChange?.(transform)
    })
  }

  protected cancelLiveTransform() {
    if (this.liveFrame !== null) cancelAnimationFrame(this.liveFrame)
    this.liveFrame = null
  }

  /** Whether the most recent pointer sequence was claimed by a gizmo handle. */
  consumeTransformInteraction(): boolean {
    if (!this.transformInteractionPending) return false
    this.transformInteractionPending = false
    if (this.transformInteractionClearTimer !== null) {
      clearTimeout(this.transformInteractionClearTimer)
      this.transformInteractionClearTimer = null
    }
    return true
  }

  setSnap(enabled: boolean, values?: Partial<Omit<ModelViewerSnap, 'enabled'>>) {
    this.snapEnabled = enabled
    const translation = values?.translation ?? 1
    const rotation = MathUtils.degToRad(values?.rotation ?? 15)
    this.scaleSnapStep = values?.scale ?? 0.1
    this.transformControls.setTranslationSnap(enabled ? translation : null)
    this.transformControls.setRotationSnap(enabled ? rotation : null)
    this.transformControls.setScaleSnap(enabled ? this.scaleSnapStep : null)
  }

  /** Frame the current selection, keeping the current viewing direction. */
  focusSelection() {
    const object = this.editSelection ? this.model.getEditObject(this.editSelection) : null
    if (!object) return this.positionCamera()
    this.scene.updateMatrixWorld(true)
    const selection = this.editSelection!
    const bounds =
      (!selection.locator
        ? this.model.getEdgeTargetBounds([
            { bone: selection.bone, cube: selection.cube, subtree: selection.cube === null }
          ])
        : null) ?? new Box3().setFromObject(object)
    if (bounds.isEmpty()) {
      // Bones and locators have no volume; frame their pivot instead.
      const point = object.getWorldPosition(new Vector3())
      bounds.setFromCenterAndSize(point, new Vector3(4, 4, 4))
    }
    const center = bounds.getCenter(new Vector3())
    const radius = Math.max(bounds.getSize(new Vector3()).length() * 0.5, 1)
    const direction = this.camera.position.clone().sub(this.controls.target)
    if (direction.lengthSq() < 1e-8) direction.set(...CAMERA_VIEW_DIRECTIONS.perspective)
    this.moveCameraTo(center, direction.normalize(), radius * 1.6)
  }

  setCameraView(view: ModelViewerCameraView) {
    const key = view === 'side' ? 'right' : view
    const { center, radius } = this.framingSphere()
    // Axis-aligned views are orthographic, like Blockbench's numpad views.
    this.setProjection(key === 'perspective' ? 'perspective' : 'orthographic', { notify: false })
    this.moveCameraTo(center, new Vector3(...CAMERA_VIEW_DIRECTIONS[key]).normalize(), radius * 1.3)
  }

  getProjection(): ModelViewerProjection {
    return this.projection
  }

  /**
   * Swap between perspective and orthographic projection in place. The
   * apparent size at the orbit target is preserved across the swap.
   */
  setProjection(next: ModelViewerProjection, options: { notify?: boolean } = {}) {
    if (this.disposed || next === this.projection) return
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
    this.projection = next
    this.cameraTween = null
    this.controls.object = to
    this.transformControls.camera = to
    this.updateCameraAspect()
    to.lookAt(target)
    this.controls.update()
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
    return { quaternion: [x, y, z, w], projection: this.projection }
  }

  protected notifyCameraListeners() {
    if (this.cameraListeners.size === 0) return
    const state = this.getCameraState()
    for (const listener of this.cameraListeners) listener(state)
  }

  /**
   * Orbit target and radius for whole-model framing. Real geometry bounds
   * win; the description's visible bounds (in blocks) are only a fallback for
   * models without faces, e.g. locator-only geometry.
   */
  protected framingSphere(): { center: Vector3; radius: number } {
    const bounds = this.sceneBounds()
    if (!bounds.isEmpty()) {
      const sphere = bounds.getBoundingSphere(new Sphere())
      return { center: sphere.center, radius: Math.max(sphere.radius, 1) }
    }
    const visibleBounds = this.model.getVisibleBounds()
    if (visibleBounds) {
      const units = BEDROCK_MODEL_UNITS_PER_BLOCK
      return {
        center: new Vector3(...visibleBounds.offset).multiplyScalar(units),
        radius: Math.max(
          (Math.hypot(visibleBounds.width, visibleBounds.height, visibleBounds.width) * units) / 2,
          1
        )
      }
    }
    return { center: new Vector3(), radius: 16 }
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
      this.projection === 'orthographic'
        ? Math.max(radius * 4, 64)
        : this.perspectiveFitDistance(radius)
    const toPosition = center.clone().addScaledVector(direction, distance)
    const toZoom = this.projection === 'orthographic' ? 1 / fit : this.camera.zoom
    if (this.projection === 'perspective') this.perspectiveCamera.far = Math.max(1000, distance * 8)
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

  setDisplayOptions(options: Partial<ModelViewerDisplayOptions>) {
    if (this.disposed) return
    const next = { ...this.displayOptions, ...options }
    const wireframeChanged = next.wireframe !== this.displayOptions.wireframe
    this.displayOptions = next
    if (this.groundGrid) this.groundGrid.visible = next.grid && !this.itemDisplay
    if (wireframeChanged) this.rebuildWireframe()
    this.requestRendering(true)
  }

  /**
   * Show the model as an item: moved by a display transform inside a one-block
   * frame, seen from `view`. The camera of the model view comes back with null.
   * `key` names what is shown; only a new one moves the camera, so a transform
   * can be edited while it is watched.
   */
  setItemDisplay(display: { key: string; matrix: Mat4; view: ModelViewerCameraView } | null) {
    if (this.disposed) return
    const previous = this.itemDisplay
    if (!display) {
      if (!previous) return
      this.itemDisplay = null
      this.removeDisplayFrame(previous.frame)
      this.modelStage.matrix.identity()
      this.modelStage.matrixWorldNeedsUpdate = true
      this.cameraTween = null
      this.restoreViewport(previous.viewport)
      this.notifyCameraListeners()
    } else {
      this.modelStage.matrix.fromArray(display.matrix)
      this.modelStage.matrixWorldNeedsUpdate = true
      if (previous?.key !== display.key) {
        const viewport = previous?.viewport ?? this.captureViewport()
        const frame = previous?.frame ?? this.createDisplayFrame()
        this.itemDisplay = { key: display.key, frame, viewport }
        this.setProjection(display.view === 'perspective' ? 'perspective' : 'orthographic', {
          notify: false
        })
        const direction = CAMERA_VIEW_DIRECTIONS[display.view === 'side' ? 'right' : display.view]
        this.moveCameraTo(
          new Vector3(),
          new Vector3(...direction).normalize(),
          BEDROCK_MODEL_UNITS_PER_BLOCK * 0.75
        )
      }
    }
    if (this.groundGrid) this.groundGrid.visible = this.displayOptions.grid && !this.itemDisplay
    this.setHoverHit(null)
    this.selectionHelper?.update()
    // The onion skin is drawn where the model was: draw it again where it is.
    if (this.onionSkin) this.setOnionSkin(this.onionSkin)
    this.requestRendering(true)
  }

  /** The outline of one block around the origin, where display transforms place items. */
  protected createDisplayFrame(): LineSegments {
    const units = BEDROCK_MODEL_UNITS_PER_BLOCK
    const box = new BoxGeometry(units, units, units)
    const frame = new LineSegments(
      new EdgesGeometry(box),
      new LineBasicMaterial({
        color: VIEWPORT_THEME[this.colorMode].gridCenter,
        transparent: true,
        opacity: 0.6
      })
    )
    box.dispose()
    frame.name = '#item-display-frame'
    frame.raycast = () => {}
    this.scene.add(frame)
    return frame
  }

  protected removeDisplayFrame(frame = this.itemDisplay?.frame) {
    if (!frame) return
    this.scene.remove(frame)
    frame.geometry.dispose()
    ;(frame.material as LineBasicMaterial).dispose()
  }

  getDisplayOptions(): ModelViewerDisplayOptions {
    return { ...this.displayOptions }
  }

  /** Gizmo axes follow the selection (local) or the model root (world). */
  setTransformSpace(space: ModelViewerTransformSpace) {
    this.transformSpace = space
    this.transformControls.setSpace(space)
    this.requestRendering(true)
  }

  /** Outline hovered cubes/bones; the listener receives every hover change. */
  setHoverEnabled(enabled: boolean, listener?: (hit: ModelViewerHit | null) => void) {
    this.hoverEnabled = enabled
    this.onHover = listener
    if (!enabled) this.setHoverHit(null)
  }

  protected setHoverHit(hit: ModelViewerHit | null) {
    const key = hit ? `${hit.bone}\u0000${hit.cube ?? ''}\u0000${hit.locator ?? ''}` : null
    if (key === this.hoverKey) return
    this.hoverKey = key
    this.disposeOverlay(this.hoverOverlay)
    this.hoverOverlay = null
    if (hit && !hit.locator) {
      this.hoverOverlay = this.model.createEdgeOverlay(
        [{ bone: hit.bone, cube: hit.cube }],
        this.hoverOverlayMaterial
      )
      if (this.hoverOverlay) this.hoverOverlay.renderOrder = 998
    }
    this.onHover?.(hit)
    this.requestRendering(true)
  }

  /** Show the entity as it was at a moment of its trace; null plays on. */
  rewindEntity(time: number | null) {
    this.model.rewindTo(time)
    this.requestRendering(true)
  }

  /** Outline `bones` (with their children) as a panel points at them; none clears. */
  setHighlightedBones(bones: readonly string[]) {
    const key = bones.join('\n')
    if (key === this.highlightKey) return
    this.highlightKey = key
    this.disposeOverlay(this.highlightOverlay)
    this.highlightOverlay = bones.length
      ? this.model.createEdgeOverlay(
          bones.map(bone => ({ bone, cube: null, subtree: true })),
          this.hoverOverlayMaterial
        )
      : null
    if (this.highlightOverlay) this.highlightOverlay.renderOrder = 998
    this.requestRendering(true)
  }

  protected rebuildWireframe() {
    this.disposeOverlay(this.wireframeOverlay)
    this.wireframeOverlay = this.displayOptions.wireframe
      ? this.model.createEdgeOverlay('all', this.wireframeMaterial)
      : null
    if (this.wireframeOverlay) this.wireframeOverlay.renderOrder = 997
  }

  /** Remove an overlay; its shared vertex attributes stay owned by the model. */
  protected disposeOverlay(overlay: Mesh | null) {
    if (!overlay) return
    overlay.removeFromParent()
    overlay.geometry.dispose()
  }

  protected clearModelOverlays() {
    this.disposeOverlay(this.wireframeOverlay)
    this.wireframeOverlay = null
    this.disposeOverlay(this.selectionOverlay)
    this.selectionOverlay = null
    this.disposeOverlay(this.hoverOverlay)
    this.hoverOverlay = null
    this.hoverKey = null
    this.disposeOverlay(this.highlightOverlay)
    this.highlightOverlay = null
    this.highlightKey = ''
    this.removeCubeOutline()
  }

  /** Editor outliner visibility — not written into geometry JSON. */
  setHiddenBones(names: Iterable<string>) {
    const next = new Set(names)
    if (next.size === this.hiddenBones.size && [...next].every(name => this.hiddenBones.has(name)))
      return
    const previous = this.hiddenBones
    this.hiddenBones = next
    this.applyBoneVisibility(previous)
  }

  loadAnimations(animations: Record<string, ISingleAnimation>) {
    if (this.disposed) return
    this.model.animator.clearAnimations()
    for (const [id, data] of Object.entries(animations)) {
      this.model.animator.addAnimation(id, data)
    }
    this.requestRendering(true)
  }

  /**
   * Pose the entity as it rests in the game: the clips its animation
   * controllers start, on the animator's rest layer under every editor clip.
   * Editor clips, selection and pose capture never see the rest clips. The
   * editor owns visibility and alpha: parts the render controllers hide stay
   * shown (the outliner could not reveal them), and blending stays inferred
   * from texture alpha, so painted alpha shows as painted. Null returns to
   * the bind pose.
   */
  setEntityState(state: EntityState | null) {
    if (this.disposed) return
    this.entityState = state
    this.applyEntityRestState()
    this.requestRendering(true)
  }

  /**
   * The loaded geometry's `format_version`: clips read a legacy (pre-1.12)
   * bone's position `this` in the legacy frame. Kept across `setModel`.
   */
  setGeometryFormat(formatVersion: string | null) {
    if (this.disposed) return
    this.geometryFormat = formatVersion
    this.model.setGeometryFormat(formatVersion)
    this.requestRendering(true)
  }

  /**
   * Run the entity under these queries (walking, hurt, a variant): its
   * controllers move to the states they pick. Preview only; nothing is saved.
   */
  setEntityScenario(scenario: EntityScenario, variables?: Readonly<Record<string, number>>) {
    if (this.disposed) return
    this.model.animator.setEntityScenario(scenario, variables)
    this.model.updateEntity()
    this.requestRendering()
  }

  /**
   * Evaluate the editor's clips (the timeline, its curves and onion skin)
   * under a scenario; null uses the preview's own queries. Kept across
   * `setModel`.
   */
  setClipScenario(scenario: ClipScenario | null) {
    if (this.disposed) return
    this.model.animator.setClipScenario(scenario)
    if (this.onionSkin) this.setOnionSkin(this.onionSkin)
    this.requestRendering(true)
  }

  /**
   * Draw the entity as the game does: the parts, materials, tints and texture
   * its render controllers pick, every frame. Off by default, so the editor
   * owns visibility and painted alpha. `onTextures` receives the texture
   * layers the controllers pick, bottom first and as the definition names
   * them, for the host to load (`setTexture`, `setTextureLayers`).
   */
  setEntityRendering(
    enabled: boolean,
    onTextures?: (textures: string[]) => void,
    onPasses?: (passes: EntityPassRequest[]) => void
  ) {
    if (this.disposed) return
    this.entityRendering = { enabled, onTextures, onPasses }
    this.model.setEntityRendering(enabled, onTextures, onPasses)
    this.requestRendering()
  }
  protected entityRendering: {
    enabled: boolean
    onTextures?: (textures: string[]) => void
    onPasses?: (passes: EntityPassRequest[]) => void
  } = { enabled: false }

  /**
   * Draw render controllers' other geometries, loaded by the host from the
   * passes `setEntityRendering` reports; posed by this model's bones.
   */
  setGeometryPasses(passes: readonly GeometryPass[]) {
    if (this.disposed) return
    void this.model.setGeometryPasses(passes).then(() => this.requestRendering())
  }

  /**
   * The current view rendered offscreen at `width`×`height`, as a PNG data
   * URL: one frame of the model as it stands now, with the editor's camera.
   */
  captureFrame(width = 160, height = 160): string | null {
    if (this.disposed || typeof document === 'undefined') return null
    const target = new WebGLRenderTarget(width, height, { colorSpace: SRGBColorSpace })
    const camera = this.camera
    const aspect = camera instanceof PerspectiveCamera ? camera.aspect : camera.right
    // The model alone, on a transparent background: no grid, selection or gizmos.
    const helpers = (
      [
        this.groundGrid,
        this.itemDisplay?.frame,
        this.coordinateOverlayGroup,
        this.onionGroup,
        this.selectionHelper,
        this.selectionOverlay,
        this.cubeOutline,
        this.hoverOverlay,
        this.highlightOverlay,
        this.wireframeOverlay,
        this.pivotMarker,
        this.resizeHandles?.group,
        this.transformControls.getHelper()
      ] as (Object3D | null | undefined)[]
    ).filter((object): object is Object3D => !!object && object.visible)
    const background = this.scene.background
    const clearAlpha = this.renderer.gl.getClearAlpha()
    for (const helper of helpers) helper.visible = false
    this.scene.background = null
    this.renderer.gl.setClearAlpha(0)
    try {
      setCameraAspect(camera, width / height)
      this.scene.updateMatrixWorld(true)
      // Into the capture target directly: the viewport renderer's own render draws to the screen.
      this.renderer.gl.setRenderTarget(target)
      this.renderer.gl.render(this.scene, camera)
      const pixels = new Uint8Array(width * height * 4)
      this.renderer.gl.readRenderTargetPixels(target, 0, 0, width, height, pixels)
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) return null
      const image = context.createImageData(width, height)
      // GL rows run bottom up.
      for (let row = 0; row < height; row++)
        image.data.set(
          pixels.subarray((height - 1 - row) * width * 4, (height - row) * width * 4),
          row * width * 4
        )
      context.putImageData(image, 0, 0)
      return canvas.toDataURL('image/png')
    } finally {
      for (const helper of helpers) helper.visible = true
      this.scene.background = background
      this.renderer.gl.setClearAlpha(clearAlpha)
      this.renderer.gl.setRenderTarget(null)
      target.dispose()
      setCameraAspect(camera, aspect)
    }
  }

  /** Draw texture layers over the base texture, bottom first (the base excluded). */
  setTextureLayers(urls: readonly string[]) {
    if (this.disposed) return
    void this.model.setTextureLayers(urls).then(() => this.requestRendering())
  }

  protected applyEntityRestState() {
    const state = this.entityState
    this.model.animator.setEntity(state)
    this.model.setEntityRendering?.(
      this.entityRendering.enabled,
      this.entityRendering.onTextures,
      this.entityRendering.onPasses
    )
    if (this.model.animator.shouldTick) this.requestRendering()
  }

  upsertAnimation(id: string, animation: ISingleAnimation) {
    if (this.disposed) return
    this.model.animator.upsertAnimation(id, animation)
    this.requestRendering(true)
    if (this.model.animator.shouldTick) this.requestRendering()
  }

  removeAnimation(id: string) {
    if (this.disposed) return false
    const removed = this.model.animator.removeAnimation(id)
    if (removed) this.requestRendering(true)
    return removed
  }

  renameAnimation(from: string, to: string) {
    if (this.disposed) return false
    const renamed = this.model.animator.renameAnimation(from, to)
    if (renamed) this.requestRendering(true)
    return renamed
  }

  /**
   * Select + start one clip without stopping others unless `exclusive`.
   * Defaults to exclusive for preview tabs; Animate panel passes `{ exclusive: false }`.
   */
  playAnimation(id: string, options?: { exclusive?: boolean }) {
    if (this.disposed) return false
    const played = this.model.animator.play(id, {
      exclusive: options?.exclusive !== false
    })
    if (played) {
      // Non-immediate so render() starts the RAF tick loop.
      this.requestRendering()
    }
    return played
  }

  setClipPlaying(id: string, playing: boolean) {
    if (this.disposed) return false
    const ok = this.model.animator.setClipPlaying(id, playing)
    if (ok) {
      this.requestRendering(true)
      if (playing) this.requestRendering()
    }
    return ok
  }

  /** Stop one clip, remove it from the additive stack, and clear its effects. */
  stopAnimation(id?: string) {
    if (this.disposed) return false
    const ok = this.model.animator.stop(id)
    if (ok) this.requestRendering(true)
    return ok
  }

  getPlayingAnimationIds(): string[] {
    return this.model.animator.getPlayingAnimationIds()
  }

  selectAnimation(id: string | null) {
    if (this.disposed) return false
    return this.model.animator.select(id)
  }

  /**
   * Pause one clip, or every clip when `id` is omitted (preview / leave Animate).
   */
  pauseAnimation(id?: string) {
    if (this.disposed) return
    if (id) this.model.animator.pause(id)
    else this.model.animator.pauseAll()
    this.requestRendering(true)
  }

  /** Restore bind/rest pose (clears leftover animation transforms). */
  resetToBindPose() {
    if (this.disposed) return
    this.model.animator.resetToBindPose()
    this.requestRendering(true)
  }

  /**
   * Seek one clip's local playhead and resample the full stack.
   * Other clips keep their own times.
   */
  seekAnimation(id: string, time: number) {
    if (this.disposed) return false
    const sought = this.model.animator.seek(id, time)
    if (!sought) return false
    const playing = this.model.animator.getAnimation(id)?.running ?? false
    this.requestRendering(true)
    if (playing || this.model.animator.shouldTick) this.requestRendering()
    return true
  }

  getAnimationState(): ModelViewerAnimationState {
    const id =
      this.model.animator.getActiveAnimationId() ??
      this.model.animator.listAnimationIds()[0] ??
      null
    const animation = id ? this.model.animator.getAnimation(id) : undefined
    const playingIds = this.model.animator.getPlayingAnimationIds()
    return {
      id,
      playing: animation?.running ?? false,
      time: animation?.currentTime ?? 0,
      length: animation?.length ?? 0,
      loop: animation ? animation.loop : false,
      ...(() => {
        const events = this.model.animator.consumeRecentEvents()
        return {
          recentSounds: events.sounds,
          recentParticles: events.particles,
          recentTimeline: events.timeline
        }
      })(),
      playingIds,
      pausedIds: playingIds.filter(id => !this.model.animator.getAnimation(id)?.running)
    }
  }

  setAnimationPlaybackSpeed(speed: number) {
    if (this.disposed) return
    this.model.animator.setClockSpeed(speed)
  }

  setAnimationEventCallbacks(callbacks: AnimationEventCallbacks = {}) {
    if (this.disposed) return
    this.model.animator.setEventCallbacks(callbacks)
  }

  /**
   * Read particle documents by the short names animation events and
   * controller states use from `effects`; the host keeps it up to date.
   */
  setParticleEffects(effects: ReadonlyMap<string, ParticleDocument>) {
    if (this.disposed) return
    this.model.animator.setParticleEffects(effects)
  }

  /** Particles named `names` loaded: the entity's current states start theirs. */
  particleEffectsLoaded(names: readonly string[]) {
    if (this.disposed) return
    this.model.animator.particleEffectsLoaded(names)
    this.requestRendering()
  }

  /**
   * Spawn `layer`'s particles into `runtime` and play its sounds through
   * `player`: the editor clips' (timeline) or the entity's (Play), each on its
   * own clock. The viewer owns both from now.
   */
  setEffectLayer(
    layer: EffectLayer,
    effects: { runtime?: ParticleRuntime; player?: AnimationSoundPlayer }
  ) {
    const { runtime, player } = effects
    if (this.disposed) {
      try {
        runtime?.dispose()
      } finally {
        player?.dispose()
      }
      return
    }
    const animator = this.model.animator
    if (runtime) {
      const previous = this.layerRuntime(layer)
      if (previous && previous !== runtime) previous.renderRoot.parent?.remove(previous.renderRoot)
      if (layer === 'editor') animator.setupParticleRuntime(runtime)
      else animator.setupEntityParticleRuntime(runtime)
      if (runtime.renderRoot.parent !== this.scene) this.scene.add(runtime.renderRoot)
    }
    if (player) {
      if (layer === 'editor') animator.setSoundPlayer(player)
      else animator.setEntitySoundPlayer(player)
    }
    this.requestRendering()
  }

  /**
   * Detach `layer`'s runtime and player, each only while it is still the one
   * given, so a late cleanup never detaches a replacement. Reports which it
   * detached (and disposed); the caller disposes the rest.
   */
  clearEffectLayer(
    layer: EffectLayer,
    expected: { runtime?: ParticleRuntime; player?: AnimationSoundPlayer }
  ): { runtime: boolean; player: boolean } {
    const cleared = { runtime: false, player: false }
    if (this.disposed) return cleared
    const animator = this.model.animator
    const runtime = this.layerRuntime(layer)
    try {
      if (runtime && runtime === expected.runtime) {
        try {
          cleared.runtime =
            layer === 'editor'
              ? animator.clearParticleRuntime(runtime)
              : animator.clearEntityParticleRuntime(runtime)
        } finally {
          runtime.renderRoot.parent?.remove(runtime.renderRoot)
        }
      }
    } finally {
      if (expected.player)
        cleared.player =
          layer === 'editor'
            ? animator.clearSoundPlayer(expected.player)
            : animator.clearEntitySoundPlayer(expected.player)
    }
    return cleared
  }

  protected layerRuntime(layer: EffectLayer): ParticleRuntime | undefined {
    const { particleRuntime, entityParticleRuntime } = this.model.animator
    return layer === 'editor' ? particleRuntime : entityParticleRuntime
  }

  /** Authored-space samples of one bone channel (see Animation.sampleChannel). */
  sampleAnimationChannel(
    id: string,
    bone: string,
    channel: 'position' | 'rotation' | 'scale',
    times: readonly number[]
  ): ([number, number, number] | null)[] | null {
    if (this.disposed) return null
    return this.model.animator.getAnimation(id)?.sampleChannel(bone, channel, times) ?? null
  }

  listAnimationIds(): string[] {
    return this.model.animator.listAnimationIds()
  }

  /**
   * Ghost outline of the model sampled at other times (onion skin).
   * Pass null to clear.
   */
  setOnionSkin(options: OnionSkinOptions | null) {
    if (this.disposed) return
    this.clearOnionSkin()
    if (!options || options.layers.length === 0) {
      this.requestRendering(true)
      return
    }
    const animation = this.model.animator.getAnimation(options.animationId)
    if (!animation) return

    const boneFilter = options.bones && options.bones.length > 0 ? new Set(options.bones) : null

    const root = new Group()
    root.name = '#onion-skin'
    this.onionGroup = root
    this.onionSkin = options
    this.scene.add(root)

    for (const layer of options.layers) {
      const material = new LineBasicMaterial({
        color: layer.color ?? 0x38bdf8,
        transparent: true,
        opacity: layer.opacity ?? 0.45,
        depthTest: true
      })
      this.onionMaterials.push(material)
      // Onion uses a detached matrix palette for the selected clip only.
      const geometry = this.model.createOnionGeometry(options.animationId, layer.time, boneFilter)
      if (!geometry) continue
      const lines = new LineSegments(geometry, material)
      this.model.getGroup().updateWorldMatrix(true, false)
      lines.matrix.copy(this.model.getGroup().matrixWorld)
      lines.matrixAutoUpdate = false
      root.add(lines)
    }
    this.requestRendering(true)
  }

  clearOnionSkin() {
    this.onionSkin = null
    if (this.onionGroup) {
      this.onionGroup.traverse(object => {
        if (object instanceof LineSegments) object.geometry.dispose()
      })
      this.scene.remove(this.onionGroup)
      this.onionGroup = null
    }
    for (const material of this.onionMaterials) material.dispose()
    this.onionMaterials = []
  }

  /** Highlight bone pivot markers for bones keyed at the selected stamp. */
  setKeyframeBoneHighlights(names: Iterable<string> | null) {
    if (this.disposed) return
    this.model.setKeyframeBoneHighlights(names, this.editMode !== 'orbit')
    this.requestRendering(true)
  }

  protected applyBoneVisibility(previous?: ReadonlySet<string>) {
    if (this.disposed) return
    // A deleted bone can return on undo. Keep its visibility current while absent.
    for (const name of previous ?? this.model.bones)
      if (!this.hiddenBones.has(name)) this.model.showBone(name)
    for (const name of this.hiddenBones) this.model.hideBone(name)
    // Visibility rebuilds the render meshes; overlays index their buffers.
    this.setHoverHit(null)
    this.rebuildWireframe()
    this.rebuildSelectionOverlay()
    this.requestRendering(true)
  }

  protected captureViewport(): ModelViewerViewport {
    return {
      projection: this.projection,
      position: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      rotation: [this.camera.rotation.x, this.camera.rotation.y, this.camera.rotation.z],
      up: [this.camera.up.x, this.camera.up.y, this.camera.up.z],
      target: [this.controls.target.x, this.controls.target.y, this.controls.target.z],
      zoom: this.camera.zoom
    }
  }

  protected restoreViewport(viewport: ModelViewerViewport) {
    if (viewport.projection !== this.projection)
      this.setProjection(viewport.projection, { notify: false })
    this.camera.position.set(...viewport.position)
    this.camera.rotation.set(...viewport.rotation)
    this.camera.up.set(...viewport.up)
    this.camera.zoom = viewport.zoom
    this.camera.updateProjectionMatrix()
    this.controls.target.set(...viewport.target)
    this.controls.update()
  }

  /**
   * Attach the gizmo to `selection`. `extra` lists additional selected
   * elements that are outlined but transformed by the host.
   */
  setEditing(
    selection: ModelViewerSelection | null,
    mode: ModelViewerEditMode,
    extra: readonly ModelViewerSelection[] = []
  ) {
    if (
      this.editMode === mode &&
      sameSelection(this.editSelection, selection) &&
      extra.length === this.extraSelections.length &&
      extra.every((entry, index) => sameSelection(entry, this.extraSelections[index]!))
    )
      return
    this.editSelection = selection
    this.editMode = mode
    this.extraSelections = [...extra]
    this.attachEditSelection()
  }

  protected attachEditSelection() {
    this.transformControls.detach()
    this.removeResizeHandles()
    this.removeSelectionHelper()
    this.removePivotMarker()
    this.removePivotControl()
    this.rebuildSelectionOverlay()
    this.controls.enabled = true
    // Select mode is represented as orbit mode by the viewer because it does
    // not attach transform controls. Keep the current editor selection's
    // locator helpers visible so they can be found and highlighted from the
    // outliner without enabling a gizmo.
    const selectedLocator = this.editSelection?.locator
      ? { bone: this.editSelection.bone, locator: this.editSelection.locator }
      : null
    this.model.setEditHelpersVisible(
      this.editMode !== 'orbit' || this.editSelection !== null,
      selectedLocator
    )
    if (!this.editSelection || this.editMode === 'orbit') {
      // Detached gizmos must not keep listening or orbit stays blocked.
      this.transformControls.enabled = false
      return
    }
    const object = this.model.getEditObject(this.editSelection)
    if (!object) {
      this.transformControls.enabled = false
      return
    }
    this.transformControls.enabled = true
    let target =
      this.editMode === 'move' || this.editMode === 'scale' || this.editSelection.cube === null
        ? object
        : (this.model.getCubePivotGroup(this.editSelection.bone, this.editSelection.cube) ?? object)
    if (this.editMode === 'pivot' && !this.editSelection.locator) {
      // Moving the actual pivot group would move its mesh/bone as well. Keep a
      // detached control in model-root coordinates so only the saved pivot
      // changes when the drag is committed.
      this.scene.updateMatrixWorld(true)
      const control = new Group()
      const worldPosition = target.getWorldPosition(new Vector3())
      this.model.getGroup().worldToLocal(worldPosition)
      control.position.copy(worldPosition)
      this.model.getGroup().add(control)
      this.pivotControl = control
      target = control
    }
    if (
      this.editMode === 'scale' &&
      this.editSelection.cube !== null &&
      !this.editSelection.locator &&
      this.attachResizeHandles(this.editSelection.bone, this.editSelection.cube)
    ) {
      this.transformControls.enabled = false
      return
    }
    this.transformControls.setMode(
      this.editMode === 'move' || this.editMode === 'pivot' ? 'translate' : this.editMode
    )
    // Scale is only meaningful along the element's own axes.
    this.transformControls.setSpace(this.editMode === 'scale' ? 'local' : this.transformSpace)
    this.transformControls.setSize(0.85)
    if (this.editMode === 'scale' && this.editSelection.cube !== null && this.snapEnabled) {
      // Scale snapping is applied against the cube's dimensions below so each
      // axis advances by one model pixel instead of a fixed ratio.
      this.transformControls.setScaleSnap(null)
    } else {
      this.transformControls.setScaleSnap(this.snapEnabled ? this.scaleSnapStep : null)
    }
    this.transformControls.attach(target)
    if (this.editSelection.locator) {
      this.selectionHelper = new BoxHelper(object, SELECTION_OUTLINE_COLOR)
      this.scene.add(this.selectionHelper)
    }
    if (this.editMode === 'pivot' && !this.editSelection.locator) {
      this.pivotMarkerTarget = target
      this.pivotMarker = new Mesh(
        new CircleGeometry(0.18, 20),
        new MeshBasicMaterial({
          color: EDITOR_PRIMARY_COLOR,
          transparent: true,
          opacity: 0.95,
          depthTest: false,
          depthWrite: false,
          side: DoubleSide
        })
      )
      this.pivotMarker.name = 'cube-pivot-marker'
      this.pivotMarker.renderOrder = 1001
      this.scene.add(this.pivotMarker)
    }
    this.requestRendering(true)
  }

  protected updatePivotMarker() {
    if (!this.pivotMarker || !this.pivotMarkerTarget) return
    this.pivotMarkerTarget.getWorldPosition(this.pivotMarker.position)
    // CircleGeometry faces +Z; point that normal toward the camera.
    this.pivotMarker.lookAt(this.camera.position)
  }

  protected applyScaleGridSnap() {
    if (
      !this.snapEnabled ||
      this.editMode !== 'scale' ||
      !this.editSelection ||
      this.editSelection.cube === null
    )
      return
    const target = this.transformControls.object
    const start = this.transformStart
    if (!target || !start) return
    const size = this.model.getCubeSize(this.editSelection.bone, this.editSelection.cube)
    if (!size) return
    for (let axis = 0; axis < 3; axis++) {
      const base = size[axis]
      if (base === undefined || base <= 0) continue
      const ratio = target.scale.toArray()[axis]! / start.scale[axis]!
      const snappedSize = Math.max(0.1, Math.round(base * Math.abs(ratio)))
      target.scale.setComponent(
        axis,
        ((Math.sign(ratio || 1) * snappedSize) / base) * start.scale[axis]!
      )
    }
  }

  /**
   * Oriented outlines for the current selection: the selected cube's gizmo
   * proxy (so the outline follows uncommitted drags), the selected bone's
   * subtree, and any additional multi-selected elements.
   */
  protected rebuildSelectionOverlay() {
    this.removeCubeOutline()
    this.disposeOverlay(this.selectionOverlay)
    this.selectionOverlay = null
    const selection = this.editSelection
    const targets: { bone: string; cube: number | null; subtree?: boolean }[] = []
    if (selection && !selection.locator) {
      if (selection.cube !== null) this.attachCubeOutline(selection.bone, selection.cube)
      else targets.push({ bone: selection.bone, cube: null, subtree: true })
    }
    for (const entry of this.extraSelections) {
      if (entry.locator || sameSelection(entry, selection)) continue
      targets.push({ bone: entry.bone, cube: entry.cube, subtree: entry.cube === null })
    }
    if (targets.length === 0) return
    this.selectionOverlay = this.model.createEdgeOverlay(targets, this.selectionOverlayMaterial)
    if (this.selectionOverlay) this.selectionOverlay.renderOrder = 999
  }

  protected attachCubeOutline(bone: string, cube: number) {
    const proxy = this.model.getCubeProxyMesh(bone, cube)
    if (!proxy) return
    const outline = new LineSegments(
      new EdgesGeometry(proxy.geometry),
      this.selectionOverlayMaterial
    )
    outline.name = '#cube-selection-outline'
    outline.renderOrder = 999
    outline.raycast = () => {}
    proxy.add(outline)
    this.cubeOutline = outline
  }

  protected removeCubeOutline() {
    if (!this.cubeOutline) return
    this.cubeOutline.removeFromParent()
    this.cubeOutline.geometry.dispose()
    this.cubeOutline = null
  }

  protected removePivotMarker() {
    if (!this.pivotMarker) {
      this.pivotMarkerTarget = undefined
      return
    }
    this.scene.remove(this.pivotMarker)
    this.pivotMarker.geometry.dispose()
    const material = this.pivotMarker.material
    if (Array.isArray(material)) material.forEach(entry => entry.dispose())
    else material.dispose()
    this.pivotMarker = undefined
    this.pivotMarkerTarget = undefined
  }

  protected removePivotControl() {
    this.pivotControl?.parent?.remove(this.pivotControl)
    this.pivotControl = undefined
  }

  protected removeSelectionHelper() {
    if (!this.selectionHelper) return
    this.scene.remove(this.selectionHelper)
    this.selectionHelper.geometry.dispose()
    if (Array.isArray(this.selectionHelper.material)) {
      for (const material of this.selectionHelper.material) material.dispose()
    } else {
      this.selectionHelper.material.dispose()
    }
    this.selectionHelper = undefined
  }

  protected captureTransformStart() {
    const object = this.transformControls.object
    if (!object) return
    this.transformStart = {
      position: [object.position.x, object.position.y, object.position.z],
      rotation: [object.rotation.x, object.rotation.y, object.rotation.z],
      scale: [object.scale.x, object.scale.y, object.scale.z]
    }
  }

  protected commitTransform() {
    const transform = this.currentTransform()
    this.transformStart = null
    if (transform) this.onTransformEnd?.(transform)
  }

  // ── Face handles: scale a cube on one side ────────────────────────────

  protected resizeHandles: ResizeHandles | null = null
  private resizeDrag: {
    handle: ResizeHandle
    origin: Vector3
    direction: Vector3
    scale: number
    start: number
    amount: number
    pointerId: number
  } | null = null

  /** Put face handles on a cube; false when it has no proxy to sit on. */
  protected attachResizeHandles(bone: string, cube: number): boolean {
    const mesh = this.model.getCubeProxyMesh(bone, cube)
    const parent = mesh?.parent
    const box = mesh?.geometry as BoxGeometry | undefined
    if (!mesh || !parent || !box?.parameters) return false
    this.resizeHandles = new ResizeHandles()
    this.resizeHandles.attach(parent, mesh.position.clone())
    this.scene.updateMatrixWorld(true)
    this.resizeHandles.updateScale(this.camera)
    return true
  }

  /** Light the arm under the pointer, as the move gizmo lights its axes. */
  private hoverResizeHandle(event: PointerEvent) {
    const handles = this.resizeHandles
    if (!handles || this.resizeDrag || this.disposed) return
    let handle: ResizeHandle | null = null
    if (event.buttons === 0) {
      const rect = this.canvasElement.getBoundingClientRect()
      this.pointer.set(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -((event.clientY - rect.top) / rect.height) * 2 + 1
      )
      this.raycaster.setFromCamera(this.pointer, this.camera)
      handle = handles.pick(this.raycaster)
    }
    if (handles.setHovered(handle)) this.requestRendering()
  }

  protected removeResizeHandles() {
    this.resizeHandles?.dispose()
    this.resizeHandles = null
  }

  private readonly onResizePointerDown = (event: PointerEvent) => {
    const handles = this.resizeHandles
    if (!handles || event.button !== 0 || this.disposed) return
    const rect = this.canvasElement.getBoundingClientRect()
    this.pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    )
    this.scene.updateMatrixWorld(true)
    this.raycaster.setFromCamera(this.pointer, this.camera)
    const handle = handles.pick(this.raycaster)
    if (!handle) return
    // The handle claims this drag: no orbit, no selection click.
    event.stopImmediatePropagation()
    event.preventDefault()
    const line = handles.axisLine(handle)
    handles.setActive(handle)
    this.resizeDrag = {
      handle,
      ...line,
      start: closestLineParameter(this.raycaster.ray, line.origin, line.direction),
      amount: 0,
      pointerId: event.pointerId
    }
    this.controls.enabled = false
    this.dragging = true
    this.transformInteractionPending = true
    window.addEventListener('pointermove', this.onResizePointerMove)
    window.addEventListener('pointerup', this.onResizePointerUp)
    window.addEventListener('pointercancel', this.onResizePointerUp)
  }

  private readonly onResizePointerMove = (event: PointerEvent) => {
    const drag = this.resizeDrag
    if (!drag || event.pointerId !== drag.pointerId) return
    const rect = this.canvasElement.getBoundingClientRect()
    this.pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    )
    this.raycaster.setFromCamera(this.pointer, this.camera)
    const along = closestLineParameter(this.raycaster.ray, drag.origin, drag.direction) - drag.start
    // Outward is positive: the cube grows on the dragged side.
    drag.amount = (along * drag.handle.side) / drag.scale
    // The gizmo stays where the drag began; its arm follows the pointer.
    this.resizeHandles?.setActive(drag.handle, drag.amount)
    this.scheduleLiveTransform()
    this.requestRendering()
  }

  private readonly onResizePointerUp = (event: PointerEvent) => {
    if (this.resizeDrag && event.pointerId === this.resizeDrag.pointerId) this.endResizeDrag(true)
  }

  private endResizeDrag(commit: boolean) {
    const drag = this.resizeDrag
    window.removeEventListener('pointermove', this.onResizePointerMove)
    window.removeEventListener('pointerup', this.onResizePointerUp)
    window.removeEventListener('pointercancel', this.onResizePointerUp)
    if (!drag) return
    const transform = this.currentTransform()
    this.resizeDrag = null
    this.resizeHandles?.setActive(null)
    this.dragging = false
    this.cancelLiveTransform()
    this.controls.enabled = true
    if (commit && transform) this.onTransformEnd?.(transform)
    // `click` follows pointerup synchronously; let it see the drag, then forget it.
    this.transformInteractionClearTimer = setTimeout(() => {
      this.transformInteractionPending = false
      this.transformInteractionClearTimer = null
    }, 0)
  }

  /** The gizmo's change since the drag began, or null without one. */
  protected currentTransform(): ModelViewerTransform | null {
    const drag = this.resizeDrag
    if (drag && this.editSelection)
      return {
        selection: this.editSelection,
        mode: 'scale',
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        resize: { axis: drag.handle.axis, side: drag.handle.side, amount: drag.amount }
      }
    const object = this.transformControls.object
    const start = this.transformStart
    const selection = this.editSelection
    if (!object || !start || !selection || this.editMode === 'orbit') return null
    return {
      selection,
      mode: this.editMode === 'pivot' ? 'move' : this.editMode,
      position: [
        object.position.x - start.position[0],
        object.position.y - start.position[1],
        object.position.z - start.position[2]
      ],
      rotation: [
        ((object.rotation.x - start.rotation[0]) * 180) / Math.PI,
        ((object.rotation.y - start.rotation[1]) * 180) / Math.PI,
        ((object.rotation.z - start.rotation[2]) * 180) / Math.PI
      ],
      scale: [
        object.scale.x / start.scale[0],
        object.scale.y / start.scale[1],
        object.scale.z / start.scale[2]
      ]
    }
  }

  /**
   * The model face under a canvas coordinate (null over nothing), with the
   * pointer ray set; undefined when the viewport cannot pick.
   */
  protected pointerFace(clientX: number, clientY: number): number | null | undefined {
    if (this.disposed) return undefined
    const rect = this.canvasElement.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return undefined
    // Picking may occur between render frames (especially after a pane resize
    // or orbit gesture), so use current camera/model transforms.
    this.scene.updateMatrixWorld(true)
    this.camera.updateMatrixWorld()
    this.pointer.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    )
    this.raycaster.setFromCamera(this.pointer, this.camera)
    return this.picker.pick(
      this.renderer.gl,
      this.scene,
      this.camera,
      clientX - rect.left,
      clientY - rect.top,
      rect.width,
      rect.height
    )
  }

  /**
   * The texel under a canvas coordinate: the part it belongs to and the
   * texture point it shows (logical texels, top-left origin), or null over
   * nothing. What you see is what a brush there paints.
   */
  texelAt(
    clientX: number,
    clientY: number
  ): (ModelViewerHit & { texel: [number, number]; materialInstance: string | null }) | null {
    const face = this.pointerFace(clientX, clientY)
    if (face === undefined || face === null) return null
    const hit = this.model.pickFace(face)
    const point = this.model.faceTexel(face, this.raycaster.ray)
    if (!hit || !point) return null
    return {
      bone: hit.bone,
      cube: hit.cube,
      face: hit.face ?? undefined,
      materialInstance: hit.materialInstance ?? null,
      texel: [Math.floor(point[0]), Math.floor(point[1])]
    }
  }

  /**
   * Find the Bedrock bone/cube under a canvas coordinate. The model is picked
   * on the GPU (one pixel, whatever its size); editor markers, which are few,
   * are raycast, and whichever is nearer along the pointer ray wins.
   */
  pick(clientX: number, clientY: number): ModelViewerHit | null {
    const face = this.pointerFace(clientX, clientY)
    if (face === undefined) return null
    const modelHit = face === null ? null : this.model.pickFace(face)
    const modelDistance =
      face === null ? Infinity : (this.model.faceRayDistance(face, this.raycaster.ray) ?? Infinity)
    for (const hit of this.raycaster.intersectObjects(this.model.getPickHelpers(), true)) {
      if (hit.distance > modelDistance) break
      if (!hit.object.visible) continue
      let object: Object3D | undefined = hit.object
      while (object) {
        const locatorMatch = /^#pivot\.(.+)#locator\.(.+)$/.exec(object.name)
        if (locatorMatch) return { bone: locatorMatch[1]!, cube: null, locator: locatorMatch[2]! }
        if (object.name === '#bone-marker') {
          const pivot = /^#pivot\.(.+)$/.exec(object.parent?.name ?? '')
          if (pivot) return { bone: pivot[1]!, cube: null }
        }
        object = object.parent ?? undefined
      }
    }
    return modelHit
      ? { bone: modelHit.bone, cube: modelHit.cube, face: modelHit.face ?? undefined }
      : null
  }

  /** Frame the whole model from the default three-quarter front view. */
  positionCamera(scale = 1.5) {
    if (this.projection !== 'perspective') this.setProjection('perspective', { notify: false })
    const { center, radius } = this.framingSphere()
    // `scale` is the historical margin factor; 1.5 leaves comfortable room.
    const distance = this.perspectiveFitDistance(radius * scale * 0.8)
    const direction = new Vector3(...CAMERA_VIEW_DIRECTIONS.perspective).normalize()
    this.cameraTween = null
    this.camera.position.copy(center).addScaledVector(direction, distance)
    this.perspectiveCamera.far = Math.max(1000, distance * 12)
    this.controls.target.copy(center)
    this.camera.lookAt(center)
    this.camera.updateProjectionMatrix()
    this.controls.update()
    this.notifyCameraListeners()
  }

  protected sceneBounds() {
    const bounds = new Box3().setFromObject(this.model.getGroup())
    if (this.coordinateOverlayGroup) bounds.expandByObject(this.coordinateOverlayGroup)
    return bounds
  }
}

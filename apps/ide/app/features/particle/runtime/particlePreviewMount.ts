import { type FrameLoop, frameLoop } from '@salpland/pyrosome/orbit'
import { openParticleViewport, type ParticleViewport } from './particleViewport'
import type { Accessor } from '@solidjs/signals'
import type { AssetChange } from '@salpland/asset-source'
import { inferParticleDuration } from '@salpland/editor-particle'
import {
  BEDROCK_MODEL_UNITS_PER_BLOCK,
  parseParticleDocument,
  type ParticleDocument
} from '@salpland/particle-renderer/core'
import { ParticleRuntime } from '@salpland/particle-renderer'
import type {
  AxesHelper,
  GridHelper,
  Group,
  PerspectiveCamera,
  Scene,
  OrthographicCamera
} from '@salpland/scene'
import type { ViewportOrbit } from '@salpland/model-viewer/orbit'
import type { ParticlePreviewContext } from '~/shared/preview/previewContext'
import type { PreviewCameraView } from '~/shared/preview/previewContracts'
import type { PreviewBinding } from '../../studio/runtime/featureRuntime'
import type { StudioCell, StudioReadCell } from '../../studio/runtime/types'
import { resolveParticleDocument } from '../../shared/particleDocuments'
import { resolveParticleAssets } from '../previewAssets'
import type { ParticlePreviewSettings } from '../types'
import { createParticleStageRun } from './particleStageScene'
import type { CameraSnapshot, ParticlePreviewPanelInput } from './particlePreviewContracts'

type Context = {
  pendingPlayback: { time: number; playing: boolean } | null
  previewTime: StudioCell<number>
  playing: StudioCell<boolean>
  captureCameraSnapshot: () => void
  cameraSnapshot: CameraSnapshot | null
  /** The camera an earlier pane of this tab left behind. */
  savedCamera: () => CameraSnapshot | null
  props: Readonly<ParticlePreviewPanelInput>
  renderer: ParticleViewport | null
  scene: Scene | null
  camera: PerspectiveCamera | OrthographicCamera | null
  controls: ViewportOrbit | null
  disposeRuntime: (releaseViewport?: boolean) => void
  loading: StudioCell<boolean>
  error: StudioCell<string | null>
  status: StudioCell<string | null>
  runtimeSession: PreviewBinding<ParticleRuntime>
  canvasRef: StudioCell<HTMLCanvasElement | null>
  replaceCanvas: () => HTMLCanvasElement | null
  bindTexturePath: (path: string | null) => void
  threeModule: typeof import('~/shared/preview/scenePrimitives') | null
  canvasSize: () => { width: number; height: number }
  gridHelper: GridHelper | null
  previewSettings: StudioReadCell<ParticlePreviewSettings>
  axesHelper: AxesHelper | null
  attachmentGroup: Group | null
  cameraView: StudioCell<PreviewCameraView>
  setProjection: (value: 'perspective' | 'orthographic') => void
  projection: StudioCell<'perspective' | 'orthographic'>
  setCameraView: (view: PreviewCameraView) => void
  resolveTexture: (
    context: ParticlePreviewContext,
    reference: string,
    sourcePath?: string
  ) => Promise<string | { url: string; resolvedPath: string; release: () => void } | null>
  readParticleDocument: (context: ParticlePreviewContext) => Promise<ParticleDocument>
  previewDuration: StudioCell<number>
  appliedSourceText: string | null
  currentSourceText: () => string | null
  appliedSourceRevision: string | number | undefined
  syncEmitterGizmo: () => void
  runtime: Accessor<ParticleRuntime | null>
  replay: () => void
  /** Runs after each simulated frame, before it is drawn. */
  onFrame: (scene: Scene, seconds: number) => void
  /** Tells what the runtime holds now, which changes without a signal. */
  publishFrame: (active: ParticleRuntime | null) => void
  pendingAssetChanges: Map<string, AssetChange>
  onAssetChange: (change: AssetChange) => Promise<void>
  cameraQuaternion: StudioCell<[number, number, number, number]>
  frames: FrameLoop | null
  requestFrame: () => void
  /** Whether something other than playing asked for the next frame. */
  isFrameRequested: boolean
  resizeObserver: ResizeObserver | null
  canvasHostRef: StudioCell<HTMLElement | null>
  resize: () => void
  previewStatus: (
    texture: { state: string; reference?: string; reason?: string; missing?: boolean },
    linkedPath: string | null
  ) => string | null
}
/** Shared particle preview mount algorithms, retaining the controller's single state owner. */
export function createParticlePreviewMount(bindings: Context) {
  async function mountPreview(preservePlayback = false) {
    const restorePlayback = preservePlayback
      ? (bindings.pendingPlayback ?? {
          time: bindings.previewTime[0](),
          playing: bindings.playing[0]()
        })
      : null
    if (restorePlayback) bindings.pendingPlayback = restorePlayback
    bindings.captureCameraSnapshot()
    const reuseViewport =
      preservePlayback &&
      !!bindings.renderer &&
      !!bindings.scene &&
      !!bindings.camera &&
      !!bindings.controls
    bindings.disposeRuntime(!reuseViewport)
    bindings.loading[1](true)
    bindings.error[1](null)
    bindings.status[1](null)
    const generation = bindings.runtimeSession.begin()
    const context = bindings.props.context
    if (!context) {
      bindings.loading[1](false)
      bindings.error[1]('Preview is not available.')
      return
    }
    const canvas = reuseViewport ? bindings.canvasRef[0]() : bindings.replaceCanvas()
    if (!canvas) {
      bindings.loading[1](false)
      bindings.error[1]('Canvas is not ready.')
      return
    }

    let loadingRuntime: ParticleRuntime | undefined
    try {
      bindings.status[1]('Resolving texture…')
      // Subscribe before any async resolution so source/texture edits during a
      // remount are queued instead of being lost while runtime.value is null.
      bindings.bindTexturePath(null)
      // A draft may change while decoding. Only acknowledge the revision
      // actually read, leaving later queued edits eligible for replay.
      const sourceText = bindings.currentSourceText()
      const sourceRevision = context.revision?.()
      const [assets, three, controlsModule, document] = await Promise.all([
        resolveParticleAssets(context, bindings.props.path),
        import('~/shared/preview/scenePrimitives'),
        import('@salpland/model-viewer/orbit'),
        bindings.readParticleDocument(context)
      ])
      if (!bindings.runtimeSession.isCurrent(generation)) return
      bindings.bindTexturePath(assets.texturePath)
      bindings.threeModule = three

      const { width, height } = bindings.canvasSize()
      // Keep the WebGL scene transparent like the model preview. The host
      // surface owns the background, so theme changes repaint this
      // preview without rebuilding the particle runtime or its canvas.
      let restoreCamera: CameraSnapshot | null = null
      if (!reuseViewport) {
        const viewport = await openParticleViewport(canvas, () => {
          if (bindings.renderer !== viewport) return
          bindings.disposeRuntime()
          bindings.error[1]('Particle preview device lost.')
        })
        if (!bindings.runtimeSession.isCurrent(generation)) {
          viewport.dispose()
          return
        }
        bindings.renderer = viewport
        viewport.setSize(width, height)
        bindings.scene = new three.Scene()
        bindings.gridHelper = new three.GridHelper(
          10 * BEDROCK_MODEL_UNITS_PER_BLOCK,
          20,
          0x64748b,
          0x334155
        )
        bindings.gridHelper.visible = bindings.previewSettings().showGrid
        bindings.scene.add(bindings.gridHelper)
        bindings.axesHelper = new three.AxesHelper(BEDROCK_MODEL_UNITS_PER_BLOCK)
        bindings.axesHelper.visible = bindings.previewSettings().showAxes
        bindings.scene.add(bindings.axesHelper)
        bindings.attachmentGroup = new three.Group()
        bindings.scene.add(bindings.attachmentGroup)
        const lastCamera = bindings.cameraSnapshot ?? bindings.savedCamera()
        restoreCamera = lastCamera?.path === bindings.props.path ? lastCamera : null
        bindings.camera = new three.PerspectiveCamera(70, width / height, 0.01, 2000)
        if (restoreCamera) {
          bindings.camera.position.set(...restoreCamera.position)
          bindings.camera.up.set(...restoreCamera.up)
          bindings.cameraView[1](restoreCamera.view)
        } else {
          bindings.camera.position.set(
            4 * BEDROCK_MODEL_UNITS_PER_BLOCK,
            2 * BEDROCK_MODEL_UNITS_PER_BLOCK,
            4 * BEDROCK_MODEL_UNITS_PER_BLOCK
          )
        }
        bindings.controls = new controlsModule.ViewportOrbit(
          bindings.camera,
          canvas,
          bindings.requestFrame
        )
        if (restoreCamera) bindings.controls.target.set(...restoreCamera.target)
        else bindings.controls.target.set(0, 0, 0)
        bindings.camera.lookAt(bindings.controls.target)
      }
      if (
        !bindings.renderer ||
        !bindings.scene ||
        !bindings.camera ||
        !bindings.controls ||
        !bindings.attachmentGroup
      )
        throw new Error('Viewport is not ready.')
      if (!reuseViewport) {
        const requestedView = bindings.cameraView[0]()
        bindings.setProjection(restoreCamera?.projection ?? bindings.projection[0]())
        if (!restoreCamera) bindings.setCameraView(requestedView)
        else if (bindings.camera) {
          bindings.camera.zoom = restoreCamera.zoom
          bindings.camera.updateProjectionMatrix()
        }
      }

      const stageRun = createParticleStageRun(
        bindings.previewSettings(),
        bindings.props.entity?.locator() ?? null
      )
      const parsed = parseParticleDocument(document)
      bindings.previewDuration[1](inferParticleDuration(parsed))
      const activeRuntime = new ParticleRuntime({
        ...stageRun.runtime,
        maxSubSteps: 8,
        assets: {
          resolveParticle: (reference, sourcePath) =>
            resolveParticleDocument({ ...context, ...context.entities }, reference, sourcePath),
          resolveTexture: (reference, sourcePath) =>
            bindings.resolveTexture(context, reference, sourcePath)
        }
      })
      loadingRuntime = activeRuntime
      const instance = await activeRuntime.loadEffect(
        document,
        stageRun.instance(parsed, bindings.attachmentGroup)
      )
      if (!bindings.runtimeSession.isCurrent(generation)) {
        activeRuntime.dispose()
        return
      }
      // The preview resolver is authoritative even while the language index is
      // still warming. Keep asset subscriptions and editor actions attached to
      // the PNG that was actually decoded rather than optional cache metadata.
      const linkedTexturePath = instance.textureStatus.resolvedPath ?? assets.texturePath
      bindings.bindTexturePath(linkedTexturePath)
      bindings.appliedSourceText = sourceText
      bindings.appliedSourceRevision = sourceRevision
      loadingRuntime = undefined
      if (!bindings.runtimeSession.attach(activeRuntime, generation)) return
      bindings.syncEmitterGizmo()
      const playbackToRestore = bindings.pendingPlayback ?? restorePlayback
      if (playbackToRestore) {
        await activeRuntime.seek(playbackToRestore.time)
        if (!bindings.runtimeSession.isCurrent(generation) || bindings.runtime() !== activeRuntime)
          return
        if (!playbackToRestore.playing) activeRuntime.pause()
        bindings.playing[1](playbackToRestore.playing)
        bindings.previewTime[1](playbackToRestore.time)
        bindings.pendingPlayback = null
      }
      if (!bindings.playing[0]()) activeRuntime.pause()
      const pendingChanges = [...bindings.pendingAssetChanges.values()]
      bindings.pendingAssetChanges.clear()
      for (const change of pendingChanges) {
        if (
          !bindings.runtimeSession.isCurrent(generation) ||
          bindings.runtime() !== activeRuntime
        ) {
          activeRuntime.dispose()
          return
        }
        await bindings.onAssetChange(change)
      }
      if (!bindings.runtimeSession.isCurrent(generation) || bindings.runtime() !== activeRuntime) {
        activeRuntime.dispose()
        return
      }

      let disposed = false
      let published = -Infinity
      bindings.frames = frameLoop((seconds, now, immediate) => {
        if (
          disposed ||
          bindings.props.isPanelShown?.() === false ||
          !bindings.runtimeSession.isCurrent(generation) ||
          !bindings.runtime() ||
          !bindings.renderer ||
          !bindings.scene ||
          !bindings.camera ||
          !bindings.controls
        )
          return false
        const gliding = bindings.controls.step(seconds)
        const q = bindings.camera.quaternion
        const previous = bindings.cameraQuaternion[0]()
        if (
          Math.abs(q.x - previous[0]) > 0.00001 ||
          Math.abs(q.y - previous[1]) > 0.00001 ||
          Math.abs(q.z - previous[2]) > 0.00001 ||
          Math.abs(q.w - previous[3]) > 0.00001
        )
          bindings.cameraQuaternion[1]([q.x, q.y, q.z, q.w])
        const runtime = bindings.runtime()!
        const hasStepped = runtime.advance(
          seconds * bindings.previewSettings().playbackSpeed,
          bindings.camera
        )
        const effect = runtime.effects.values().next().value
        if (effect && bindings.playing[0]()) {
          // A one-shot effect starts over once its last particle is gone.
          const over =
            effect.finished ||
            (bindings.props.replayAt != null &&
              effect.elapsedTimeSeconds >= bindings.props.replayAt)
          const repeats =
            bindings.previewSettings().loop && effect.definition.lifetimeMode !== 'looping'
          // What it started plays on; only a looping part would never end.
          let waiting = false
          if (over && !effect.activeParticleCount)
            for (const other of runtime.effects) {
              if (other.activeParticleCount && other.definition.lifetimeMode !== 'looping') {
                waiting = true
                break
              }
            }
          if (over && repeats && !effect.activeParticleCount && !waiting) bindings.replay()
          else if (effect.finished && !waiting) bindings.playing[1](false)
        }
        const moving = gliding || bindings.playing[0]()
        // Particles move 60 times a second. A faster screen keeps the picture in between.
        if (hasStepped || gliding || immediate || !moving || bindings.isFrameRequested) {
          bindings.isFrameRequested = false
          bindings.onFrame(bindings.scene, effect?.elapsedTimeSeconds ?? 0)
          bindings.renderer.render(bindings.scene, bindings.camera, runtime)
        }
        // The readouts are text, which costs more to show than the frame and cannot be read faster.
        if (!moving || now - published >= 100) {
          published = now
          bindings.publishFrame(runtime)
        }
        return moving
      })
      const originalDispose = activeRuntime.dispose.bind(activeRuntime)
      activeRuntime.dispose = () => {
        disposed = true
        originalDispose()
      }
      bindings.resizeObserver?.disconnect()
      const host = bindings.canvasHostRef[0]()
      if (host && typeof ResizeObserver !== 'undefined') {
        bindings.resizeObserver = new ResizeObserver(bindings.resize)
        bindings.resizeObserver.observe(host)
      }
      bindings.loading[1](false)
      bindings.status[1](bindings.previewStatus(instance.textureStatus, linkedTexturePath))
      bindings.publishFrame(activeRuntime)
      bindings.requestFrame()
    } catch (err) {
      loadingRuntime?.dispose()
      if (!bindings.runtimeSession.isCurrent(generation)) return
      bindings.disposeRuntime()
      bindings.error[1](err instanceof Error ? err.message : String(err))
      bindings.loading[1](false)
      bindings.status[1](null)
    }
  }

  return { mountPreview }
}

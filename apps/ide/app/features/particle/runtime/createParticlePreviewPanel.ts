import type { ParticleViewport } from './particleViewport'
import { parsePreviewChange } from '~/shared/preview/documentFrames'
import { untrack } from '@solidjs/signals'
import { createEffect } from '@solidjs/signals'
import { createSignal, createMemo, createStore, onCleanup } from '@solidjs/signals'
import type { AssetChange } from '@salpland/asset-source'
import { createParticleSeekController, inferParticleDuration } from '@salpland/editor-particle'
import { parseParticleDocument, type ParticleDocument } from '@salpland/particle-renderer/core'
import type { ParticleEffectInstance, TextureSource } from '@salpland/particle-renderer/three'
import { assetPathsMatch, resolvePreviewTextureSource } from '~/shared/preview/assetStore'
import type { ParticlePreviewContext } from '~/shared/preview/previewContext'
import type { PreviewCameraView } from '~/shared/preview/previewContracts'
import type { FeatureRuntime } from '../../studio/runtime/featureRuntime'
import { disposeParticleGuides } from '../particleStageGuides'
import { copyParticlePreviewSettings, DEFAULT_PARTICLE_PREVIEW_SETTINGS } from '../types'
import { createParticlePicking } from './particlePicking'
import { createParticlePreviewCamera } from './particlePreviewCamera'
import type {
  CameraSnapshot,
  OrbitControlsModule,
  ParticlePreviewPanelProps,
  ThreeModule
} from './particlePreviewContracts'
import { createParticlePreviewMount } from './particlePreviewMount'
import { createParticlePreviewPlayback } from './particlePreviewPlayback'
import { attachParticleStageInput } from './particleStageInput'

export type { ParticlePreviewPanelInput } from './particlePreviewContracts'
export function createParticlePreviewPanel(
  props: ParticlePreviewPanelProps,
  features: FeatureRuntime
) {
  const canvasHostRef = createSignal<HTMLElement | null>(null)
  const canvasRef = createSignal<HTMLCanvasElement | null>(null)
  const loading = createSignal(true)
  const error = createSignal<string | null>(null)
  const status = createSignal<string | null>(null)
  const playing = createSignal(props.initialPlaying ?? true)
  const previewTime = createSignal(0)
  const previewDuration = createSignal(10)
  const duration = () => props.effectDuration ?? previewDuration[0]()
  const cameraView = createSignal<PreviewCameraView>('perspective')
  const projection = createSignal<'perspective' | 'orthographic'>('perspective')
  const cameraQuaternion = createSignal<[number, number, number, number]>([0, 0, 0, 1])
  const [localSettings, setLocalSettings] = createStore({ ...DEFAULT_PARTICLE_PREVIEW_SETTINGS })
  const fps = createSignal(0)
  let frameCount = 0,
    fpsWindowStart = 0
  const previewSettings = createMemo(() =>
    copyParticlePreviewSettings({ ...localSettings, ...props.previewSettings })
  )
  const sharedDocument = features.document

  function currentSourceText(): string | null {
    const source = sharedDocument()?.source.value
    return source?.trim() ? source : null
  }

  const runtimeSession = features.preview(() => props.previewResource)
  const runtime = runtimeSession.snapshot
  let renderer: ParticleViewport | null = null
  let controls: InstanceType<OrbitControlsModule['OrbitControls']> | null = null
  let scene: InstanceType<ThreeModule['Scene']> | null = null
  let camera:
    | InstanceType<ThreeModule['PerspectiveCamera']>
    | InstanceType<ThreeModule['OrthographicCamera']>
    | null = null
  let threeModule: ThreeModule | null = null
  let resizeObserver: ResizeObserver | null = null
  let rafId = 0
  let lastFrame = 0
  let texturePath: string | null = null
  let textureRevision = 0
  let appliedSourceText: string | null = null
  let appliedSourceRevision: number | string | undefined
  let assetChangeUnsubscribe: (() => void) | undefined
  let gridHelper: InstanceType<ThreeModule['GridHelper']> | null = null
  let axesHelper: InstanceType<ThreeModule['AxesHelper']> | null = null
  let attachmentGroup: InstanceType<ThreeModule['Group']> | null = null
  let emitterGizmo: InstanceType<ThreeModule['Group']> | null = null
  let cameraSnapshot: CameraSnapshot | null = null
  let pendingPlayback: { time: number; playing: boolean } | null =
    props.initialPlaying === undefined ? null : { time: 0, playing: props.initialPlaying }
  const pendingAssetChanges = new Map<string, AssetChange>()
  let playbackGeneration = 0
  const seekController = createParticleSeekController(async time => {
    const active = runtime()
    if (!active) return
    const generation = runtimeSession.generation()
    const playbackToken = playbackGeneration
    await active.seek(
      time,
      () =>
        runtimeSession.isCurrent(generation) &&
        runtime() === active &&
        playbackToken === playbackGeneration
    )
    if (
      !runtimeSession.isCurrent(generation) ||
      runtime() !== active ||
      playbackToken !== playbackGeneration
    )
      return
    if (!playing[0]()) active.pause()
    previewTime[1](active.effects.values().next().value?.timeSeconds ?? time)
  })

  /** The instance the studio shows: the file's own, or a linked effect's oldest. */
  function shownEffect(): ParticleEffectInstance | null {
    const effects = runtime()?.effects
    if (effects)
      for (const effect of effects) if (!props.part || effect.path === props.part) return effect
    return null
  }

  /** Effects this panel hid; others may hide themselves while they load. */
  const muted = new WeakSet<ParticleEffectInstance>()
  function applyVisibility() {
    if (!props.isShown) return
    for (const effect of runtime()?.effects ?? []) {
      if (props.isShown(effect.path ?? props.path) === false) {
        if (!effect.renderNode.visible) continue
        effect.renderNode.visible = false
        muted.add(effect)
      } else if (muted.delete(effect)) effect.renderNode.visible = true
    }
  }

  const picking = createParticlePicking({
    three: () => threeModule,
    scene: () => scene,
    camera: () => camera,
    host: canvasHostRef[0],
    effect: shownEffect,
    picked: () => props.picked ?? null,
    path: () => props.pickedPath ?? null
  })

  function cancelSeek() {
    playbackGeneration++
    seekController.cancel()
  }

  function rememberRevision(revision: number | string | undefined) {
    if (typeof revision === 'number') textureRevision = Math.max(textureRevision, revision)
  }

  function nextRevision() {
    rememberRevision(props.context?.revision?.())
    return ++textureRevision
  }

  function replaceCanvas(): HTMLCanvasElement | null {
    const host = canvasHostRef[0]()
    if (!host) return null
    const canvas = document.createElement('canvas')
    canvas.className = 'block h-full w-full min-h-0'
    host.replaceChildren(canvas)
    canvasRef[1](canvas)
    return canvas
  }

  function canvasSize() {
    const rect = canvasHostRef[0]()?.getBoundingClientRect()
    return {
      width: Math.max(1, Math.floor(rect?.width ?? 480)),
      height: Math.max(1, Math.floor(rect?.height ?? 360))
    }
  }

  async function readParticleDocument(context: ParticlePreviewContext): Promise<ParticleDocument> {
    const live = currentSourceText()
    if (context.assetStore) {
      const document = await context.assetStore.readAssetJson(props.path, live)
      return { path: props.path, source: document.source }
    }
    const text = live ?? (await context.readText(props.path))
    let source: unknown
    try {
      source = await context.parseJsonc(text)
    } catch {
      source = JSON.parse(text)
    }
    if (!source || typeof source !== 'object') {
      throw new Error('Particle source must contain a JSON object.')
    }
    return { path: props.path, source: source as Record<string, unknown> }
  }

  async function resolveTexture(
    context: ParticlePreviewContext,
    reference: string,
    sourcePath?: string
  ) {
    const preferredPath =
      texturePath && assetPathsMatch(reference, texturePath) ? texturePath : null
    return context.assetStore
      ? context.assetStore.resolveAssetReference(reference, sourcePath, preferredPath)
      : resolvePreviewTextureSource(context, reference, sourcePath, preferredPath)
  }

  async function parseLiveDocument(): Promise<ParticleDocument> {
    if (!props.context) throw new Error('Preview is not available.')
    return readParticleDocument(props.context)
  }

  function disposeRuntime(releaseViewport = true) {
    if (rafId) cancelAnimationFrame(rafId)
    rafId = 0
    assetChangeUnsubscribe?.()
    assetChangeUnsubscribe = undefined
    const active = runtime()
    if (active && scene) scene.remove(active.renderRoot)
    runtimeSession.reset()
    if (releaseViewport) {
      disposeParticleGuides(emitterGizmo)
      emitterGizmo = null
      renderer?.dispose()
      renderer = null
      controls?.dispose()
      controls = null
      scene = null
      camera = null
      gridHelper = null
      axesHelper = null
      attachmentGroup = null
      picking.reset()
    }
    lastFrame = 0
    texturePath = null
    appliedSourceText = null
    appliedSourceRevision = undefined
    pendingAssetChanges.clear()
    cancelSeek()
    playing[1](props.initialPlaying ?? true)
    previewTime[1](0)
  }

  const {
    captureCameraSnapshot,
    bindTexturePath,
    resize,
    setProjection,
    setCameraView,
    frameAll,
    toggleProjection,
    setDisplay,
    syncEmitterGizmo
  } = createParticlePreviewCamera({
    get camera() {
      return camera
    },
    set camera(value) {
      camera = value
    },
    get controls() {
      return controls
    },
    get cameraSnapshot() {
      return cameraSnapshot
    },
    set cameraSnapshot(value) {
      cameraSnapshot = value
    },
    props,
    cameraView,
    get texturePath() {
      return texturePath
    },
    set texturePath(value) {
      texturePath = value
    },
    get assetChangeUnsubscribe() {
      return assetChangeUnsubscribe
    },
    set assetChangeUnsubscribe(value) {
      assetChangeUnsubscribe = value
    },
    onAssetChange,
    get renderer() {
      return renderer
    },
    canvasSize,
    projection,
    get threeModule() {
      return threeModule
    },
    runtime,
    setLocalSettings,
    get emitterGizmo() {
      return emitterGizmo
    },
    set emitterGizmo(value) {
      emitterGizmo = value
    },
    previewSettings,
    get attachmentGroup() {
      return attachmentGroup
    }
  })

  const { mountPreview } = createParticlePreviewMount({
    get pendingPlayback() {
      return pendingPlayback
    },
    set pendingPlayback(value) {
      pendingPlayback = value
    },
    previewTime,
    playing,
    captureCameraSnapshot,
    get cameraSnapshot() {
      return cameraSnapshot
    },
    props,
    get renderer() {
      return renderer
    },
    set renderer(value) {
      renderer = value
    },
    get scene() {
      return scene
    },
    set scene(value) {
      scene = value
    },
    get camera() {
      return camera
    },
    set camera(value) {
      camera = value
    },
    get controls() {
      return controls
    },
    set controls(value) {
      controls = value
    },
    disposeRuntime,
    loading,
    error,
    status,
    runtimeSession,
    canvasRef,
    replaceCanvas,
    bindTexturePath,
    get threeModule() {
      return threeModule
    },
    set threeModule(value) {
      threeModule = value
    },
    canvasSize,
    get gridHelper() {
      return gridHelper
    },
    set gridHelper(value) {
      gridHelper = value
    },
    previewSettings,
    get axesHelper() {
      return axesHelper
    },
    set axesHelper(value) {
      axesHelper = value
    },
    get attachmentGroup() {
      return attachmentGroup
    },
    set attachmentGroup(value) {
      attachmentGroup = value
    },
    cameraView,
    setProjection,
    projection,
    setCameraView,
    resolveTexture,
    readParticleDocument,
    previewDuration,
    get appliedSourceText() {
      return appliedSourceText
    },
    set appliedSourceText(value) {
      appliedSourceText = value
    },
    currentSourceText,
    get appliedSourceRevision() {
      return appliedSourceRevision
    },
    set appliedSourceRevision(value) {
      appliedSourceRevision = value
    },
    syncEmitterGizmo,
    runtime,
    replay: () => void replayPlayback(),
    onFrame: (scene, seconds) => {
      props.entity?.follow(scene, seconds)
      applyVisibility()
      picking.follow()
    },
    pendingAssetChanges,
    onAssetChange,
    get lastFrame() {
      return lastFrame
    },
    set lastFrame(value) {
      lastFrame = value
    },
    cameraQuaternion,
    get frameCount() {
      return frameCount
    },
    set frameCount(value) {
      frameCount = value
    },
    get fpsWindowStart() {
      return fpsWindowStart
    },
    set fpsWindowStart(value) {
      fpsWindowStart = value
    },
    fps,
    get rafId() {
      return rafId
    },
    set rafId(value) {
      rafId = value
    },
    get resizeObserver() {
      return resizeObserver
    },
    set resizeObserver(value) {
      resizeObserver = value
    },
    canvasHostRef,
    resize,
    previewStatus
  })

  function previewStatus(
    texture: { state: string; reference?: string; reason?: string; missing?: boolean },
    linkedPath: string | null
  ) {
    if (texture.state === 'fallback') {
      const name = texture.reference ? `“${texture.reference}”` : 'The texture'
      if (texture.missing === false)
        return `${name} could not be decoded (${texture.reason ?? 'unsupported image'}). Showing a placeholder.`
      // Vanilla atlases are referenced constantly but never part of a project.
      const vanilla =
        texture.reference && /^textures\/particle\//i.test(texture.reference)
          ? ' Vanilla textures are not bundled with Salp; add the image to your resource pack or pick a sprite.'
          : ''
      return `${name} is not in this project, so a placeholder is shown.${vanilla}`
    }
    return linkedPath ? null : 'No texture is set, so particles render untextured.'
  }

  let sourceRequest = 0
  async function updateParticleSource(
    content?: unknown,
    revision?: number | string,
    force = false,
    change?: AssetChange
  ) {
    const active = runtime()
    if (!active || !props.context) return
    const generation = runtimeSession.generation()
    const request = ++sourceRequest
    try {
      const liveText = change?.parseDraft ? null : currentSourceText()
      if (typeof content === 'string' && content === liveText && content === appliedSourceText)
        return
      if (
        !change?.parseDraft &&
        content === undefined &&
        revision !== undefined &&
        revision === appliedSourceRevision
      )
        return
      if (!force && content === undefined && liveText && liveText === appliedSourceText) return
      let nextContent = change?.parseDraft ? await change.parseDraft() : content
      if (typeof nextContent === 'string') {
        try {
          nextContent = change
            ? await parsePreviewChange(change, nextContent, props.context)
            : await props.context.parseJsonc(nextContent)
        } catch {
          nextContent = JSON.parse(nextContent as string)
        }
      } else if (nextContent === undefined) {
        nextContent = (await parseLiveDocument()).source
      }
      if (
        request !== sourceRequest ||
        !runtimeSession.isCurrent(generation) ||
        runtime() !== active
      )
        return
      await active.particleUpdated({
        path: props.path,
        kind: 'particle',
        content: nextContent,
        revision: revision ?? nextRevision()
      })
      if (
        request !== sourceRequest ||
        !runtimeSession.isCurrent(generation) ||
        runtime() !== active
      )
        return
      appliedSourceText = typeof content === 'string' ? content : liveText
      appliedSourceRevision = revision
      if (nextContent && typeof nextContent === 'object' && !Array.isArray(nextContent)) {
        previewDuration[1](
          inferParticleDuration(
            parseParticleDocument({
              path: props.path,
              source: nextContent as Record<string, unknown>
            })
          )
        )
      }
      const effect = active.effects.values().next().value
      if (effect) {
        const resolvedPath = effect.textureStatus.resolvedPath ?? null
        if (resolvedPath && (!texturePath || !assetPathsMatch(texturePath, resolvedPath))) {
          bindTexturePath(resolvedPath)
        }
        status[1](previewStatus(effect.textureStatus, texturePath))
      }
      error[1](null)
    } catch (err) {
      if (request !== sourceRequest || !runtimeSession.isCurrent(generation)) return
      error[1](err instanceof Error ? err.message : String(err))
    }
  }

  const {
    togglePlayback,
    resetPlayback,
    replayPlayback,
    stopPlayback,
    seekPlayback,
    stepPlayback,
    pausePlayback,
    restoreParticlePlayback,
    resumePlayback
  } = createParticlePreviewPlayback({
    runtime,
    playing,
    cancelSeek,
    previewTime,
    get playbackGeneration() {
      return playbackGeneration
    },
    previewDuration: duration,
    seekController,
    error,
    get pendingPlayback() {
      return pendingPlayback
    },
    set pendingPlayback(value) {
      pendingPlayback = value
    }
  })

  async function onAssetChange(change: AssetChange) {
    const context = props.context
    if (!context) return
    rememberRevision(change.revision)
    if (change.kind === 'texture') context.assetStore?.invalidateAsset(change.path)
    const active = runtime()
    if (!active) {
      const relevant =
        assetPathsMatch(change.path, props.path) ||
        (texturePath !== null && assetPathsMatch(change.path, texturePath)) ||
        (context.subscribeAssetChanges !== undefined && change.kind === 'texture')
      if (!relevant) return
      pendingAssetChanges.set(change.path, change)
      return
    }
    const generation = runtimeSession.generation()
    if (assetPathsMatch(change.path, props.path)) {
      if (liveReloadFrame !== null) cancelAnimationFrame(liveReloadFrame)
      liveReloadFrame = null
      await updateParticleSource(
        change.parseDraft ? undefined : change.content,
        change.revision,
        false,
        change
      )
      return
    }
    if (texturePath && assetPathsMatch(change.path, texturePath)) {
      if (!runtimeSession.isCurrent(generation) || runtime() !== active) return
      await active.textureUpdated({
        path: change.path,
        kind: 'texture',
        revision: change.revision,
        ...(change.content !== undefined ? { content: change.content as TextureSource } : {})
      })
      if (!runtimeSession.isCurrent(generation) || runtime() !== active) return
      const effect = active.effects.values().next().value
      if (effect) status[1](previewStatus(effect.textureStatus, texturePath))
      return
    }
    if (change.kind === 'texture') {
      if (runtimeSession.isCurrent(generation) && runtime() === active)
        await active.sourceUpdated(change)
      return
    }
    if (change.kind !== 'particle') return
    // The project publishes text; a linked effect that does not parse keeps its last version.
    let content = change.parseDraft ? undefined : change.content
    if (change.parseDraft || typeof content === 'string')
      try {
        content = await (change.parseDraft?.() ?? context.parseJsonc(content as string))
      } catch {
        return
      }
    if (runtimeSession.isCurrent(generation) && runtime() === active)
      await active.sourceUpdated({
        path: change.path,
        kind: change.kind,
        revision: change.revision,
        content
      })
  }

  let liveReloadFrame: number | null = null
  createEffect(
    () => ({ path: props.path, context: props.context, host: canvasHostRef[0]() }),
    () => {
      void untrack(() => mountPreview())
    }
  )
  createEffect(
    () =>
      props.context?.subscribeAssetChanges && sharedDocument()?.previewSnapshot
        ? undefined
        : sharedDocument()?.source.value,
    () => {
      liveReloadFrame ??= requestAnimationFrame(() => {
        liveReloadFrame = null
        void updateParticleSource()
      })
    },
    { defer: true }
  )
  createEffect(
    () => props.context?.revision?.(),
    () => {
      void untrack(() => updateParticleSource(undefined, undefined, true))
    },
    { defer: true }
  )
  const rebuildSettings = createMemo(
    () =>
      [
        previewSettings().loop,
        previewSettings().movement,
        previewSettings().parentMode,
        previewSettings().groundCollision,
        previewSettings().block,
        previewSettings().light,
        previewSettings().spawnCount,
        previewSettings().spawnInterval,
        JSON.stringify([
          previewSettings().variables,
          previewSettings().queries,
          previewSettings().tracks
        ]),
        props.entity?.locator()
      ] as const,
    { equals: (previous, next) => previous.every((value, index) => value === next[index]) }
  )
  createEffect(
    rebuildSettings,
    () => {
      void untrack(() => mountPreview(true))
    },
    { defer: true }
  )
  createEffect(
    () => [props.guides, previewSettings().showEmitterShape] as const,
    () => untrack(syncEmitterGizmo),
    { defer: true }
  )
  // Handles are dragged on the canvas host; the guides hold the targets.
  createEffect(
    () => canvasHostRef[0](),
    host => {
      if (!host) return
      return attachParticleStageInput(host, {
        three: () => threeModule,
        camera: () => camera,
        gizmo: () => emitterGizmo,
        guides: () => props.guides,
        pickAt: picking.pickAt,
        get onPick() {
          return props.onPick
        },
        get onHandle() {
          return props.onHandle
        },
        setOrbit: enabled => {
          if (controls) controls.enabled = enabled
        }
      })
    }
  )
  createEffect(
    () => [previewSettings().showGrid, previewSettings().showAxes] as const,
    ([grid, axes]) => {
      if (gridHelper) gridHelper.visible = grid
      if (axesHelper) axesHelper.visible = axes
    },
    { defer: true }
  )
  onCleanup(() => {
    if (liveReloadFrame !== null) cancelAnimationFrame(liveReloadFrame)
    resizeObserver?.disconnect()
    resizeObserver = null
    disposeRuntime()
  })

  const exposed = {
    reload: () => mountPreview(),
    toggleParticlePlayback: togglePlayback,
    stopParticlePlayback: stopPlayback,
    resetParticlePlayback: resetPlayback,
    pauseParticlePlayback: pausePlayback,
    resumeParticlePlayback: resumePlayback,
    seekParticle: seekPlayback,
    stepParticlePlayback: stepPlayback,
    restoreParticlePlayback,
    setCameraView,
    setProjection,
    toggleProjection,
    frameAll,
    fps,
    getParticlePlaybackState: () => ({
      ready: !loading[0]() && runtime() !== null,
      diagnostics: runtime()?.diagnostics ?? [],
      particleCount: [...(runtime()?.effects ?? [])].reduce(
        (count, effect) => count + effect.particles.length,
        0
      ),
      textureStatus: shownEffect()?.textureStatus ?? null,
      playing: playing[0](),
      time: previewTime[0](),
      elapsed: [...(runtime()?.effects ?? [])][0]?.elapsedTimeSeconds ?? previewTime[0](),
      duration: duration(),
      cameraView: cameraView[0](),
      projection: projection[0](),
      // A linked effect's texture is looked up when its recipe opens.
      texturePath: props.part ? null : texturePath,
      fps: fps[0]()
    })
  }

  return {
    canvasHostRef,
    cameraQuaternion,
    projection,
    setCameraView,
    toggleProjection,
    frameAll,
    setDisplay,
    loading,
    error,
    status,
    playing,
    cameraView,
    previewSettings,
    marker: picking.marker,
    updateParticleSource,
    exposed
  }
}

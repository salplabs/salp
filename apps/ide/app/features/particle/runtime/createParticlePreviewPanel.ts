import type { FrameLoop } from '@salplabs/pyrosome/orbit'
import type { ParticleViewport } from './particleViewport'
import { parsePreviewChange } from '~/shared/preview/documentFrames'
import { untrack } from '@solidjs/signals'
import { createEffect } from '@solidjs/signals'
import { createSignal, createMemo, createStore, onCleanup } from '@solidjs/signals'
import type { AssetChange } from '@salplabs/asset-source'
import { createParticleSeekController, inferParticleDuration } from '@salplabs/editor-particle'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import { valueOf } from '@salplabs/json-source/tape'
import {
  parseParticleDocument,
  type ParticleDiagnostic,
  type ParticleDocument
} from '@salplabs/particle-renderer/core'
import type {
  ParticleEffectInstance,
  ParticleRuntime,
  TextureSource
} from '@salplabs/particle-renderer'
import { assetPathsMatch, resolvePreviewTextureSource } from '~/shared/preview/assetStore'
import type { ParticlePreviewContext } from '~/shared/preview/previewContext'
import type { PreviewCameraView } from '~/shared/preview/previewContracts'
import type { FeatureRuntime } from '../../studio/runtime/featureRuntime'
import { disposeParticleGuides, highlightParticleHandle } from '../particleStageGuides'
import { watchPreviewColorMode } from '~/shared/preview/previewColorMode'
import { copyParticlePreviewSettings, DEFAULT_PARTICLE_PREVIEW_SETTINGS } from '../types'
import { createParticlePicking } from './particlePicking'
import { createParticlePreviewCamera } from './particlePreviewCamera'
import type {
  CameraSnapshot,
  ViewportOrbitModule,
  ParticlePreviewPanelProps,
  ThreeModule
} from './particlePreviewContracts'
import { createParticlePreviewMount } from './particlePreviewMount'
import { createParticlePreviewPlayback } from './particlePreviewPlayback'
import { attachParticleStageInput } from './particleStageInput'
import { createQuietRevision } from './quietRevision'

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
  // What the last frame showed. The runtime's own values change without telling anyone.
  const elapsed = createSignal(0)
  const particleCount = createSignal(0)
  const diagnostics = createSignal<readonly ParticleDiagnostic[]>([], { equals: jsonEquals })
  const shownTexture = createSignal<string | null>(null)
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
  let controls: InstanceType<ViewportOrbitModule['ViewportOrbit']> | null = null
  let scene: InstanceType<ThreeModule['Scene']> | null = null
  let camera:
    | InstanceType<ThreeModule['PerspectiveCamera']>
    | InstanceType<ThreeModule['OrthographicCamera']>
    | null = null
  let threeModule: ThreeModule | null = null
  let resizeObserver: ResizeObserver | null = null
  let frames: FrameLoop | null = null
  let isFrameRequested = false
  const requestFrame = () => {
    isFrameRequested = true
    frames?.request()
  }
  createEffect(
    () => props.isPanelShown?.() !== false,
    shown => {
      if (shown) requestFrame()
    },
    { defer: true }
  )
  let texturePath: string | null = null
  let textureRevision = 0
  let appliedSourceText: string | null = null
  let appliedSourceRevision: number | string | undefined
  let assetChangeUnsubscribe: (() => void) | undefined
  let gridHelper: InstanceType<ThreeModule['GridHelper']> | null = null
  let axesHelper: InstanceType<ThreeModule['AxesHelper']> | null = null
  let attachmentGroup: InstanceType<ThreeModule['Group']> | null = null
  let emitterGizmo: InstanceType<ThreeModule['Group']> | null = null
  let hoveredHandle: string | null = null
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
    requestFrame()
  })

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
    three: () => threeModule,
    scene: () => scene,
    camera: () => camera,
    host: canvasHostRef[0],
    effect: shownEffect,
    picked: () => props.picked ?? null,
    path: () => props.pickedPath ?? null
  })

  function publishFrame(active: ParticleRuntime | null) {
    let count = 0
    if (active) for (const effect of active.effects) count += effect.activeParticleCount
    particleCount[1](count)
    const effect = active?.effects.values().next().value
    previewTime[1](effect?.timeSeconds ?? 0)
    elapsed[1](effect?.elapsedTimeSeconds ?? 0)
    diagnostics[1](active?.diagnostics ?? [])
    shownTexture[1](texturePath)
  }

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
    const open = sharedDocument()
    if (open?.document.text.length) {
      const source = valueOf(open.document, open.document)
      if (!source || typeof source !== 'object' || Array.isArray(source)) {
        throw new Error('Particle source must contain a JSON object.')
      }
      return { path: props.path, source: source as Record<string, unknown> }
    }
    if (context.assetStore) {
      const document = await context.assetStore.readAssetJson(props.path)
      return { path: props.path, source: document.source }
    }
    const text = currentSourceText() ?? (await context.readText(props.path))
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
    frames?.dispose()
    frames = null
    assetChangeUnsubscribe?.()
    assetChangeUnsubscribe = undefined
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
    texturePath = null
    appliedSourceText = null
    appliedSourceRevision = undefined
    pendingAssetChanges.clear()
    cancelSeek()
    playing[1](props.initialPlaying ?? true)
    publishFrame(null)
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
    hoveredHandle: () => hoveredHandle,
    get emitterGizmo() {
      return emitterGizmo
    },
    set emitterGizmo(value) {
      emitterGizmo = value
    },
    previewSettings,
    get attachmentGroup() {
      return attachmentGroup
    },
    requestFrame,
    drawNow: () => frames?.now()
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
    savedCamera: () => (features.viewState()?.camera ?? null) as CameraSnapshot | null,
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
    publishFrame,
    pendingAssetChanges,
    onAssetChange,
    cameraQuaternion,
    get frames() {
      return frames
    },
    set frames(value) {
      frames = value
    },
    get isFrameRequested() {
      return isFrameRequested
    },
    set isFrameRequested(value) {
      isFrameRequested = value
    },
    requestFrame,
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
      requestFrame()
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
    requestFrame,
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
      requestFrame()
      return
    }
    if (change.kind === 'texture') {
      if (runtimeSession.isCurrent(generation) && runtime() === active) {
        await active.sourceUpdated(change)
        requestFrame()
      }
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
    if (runtimeSession.isCurrent(generation) && runtime() === active) {
      await active.sourceUpdated({
        path: change.path,
        kind: change.kind,
        revision: change.revision,
        content
      })
      requestFrame()
    }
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
    createQuietRevision(() => props.context),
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
  onCleanup(watchPreviewColorMode(() => untrack(syncEmitterGizmo)))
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
      requestFrame()
    },
    { defer: true }
  )
  // What else a frame shows besides the effect itself.
  createEffect(
    () => [
      playing[0](),
      props.picked,
      props.pickedPath,
      props.part,
      props.entity?.shown(),
      props.entity?.locator(),
      previewSettings(),
      runtime() && [...runtime()!.effects].map(effect => props.isShown?.(effect.path ?? props.path))
    ],
    requestFrame
  )
  const getCamera = () => {
    captureCameraSnapshot()
    return cameraSnapshot
  }
  /** The tab's next pane looks from here. */
  function saveCamera() {
    const camera = getCamera()
    if (camera)
      features.updateViewState(draft => {
        draft.camera = camera
      })
  }

  onCleanup(() => {
    untrack(saveCamera)
    if (liveReloadFrame !== null) cancelAnimationFrame(liveReloadFrame)
    resizeObserver?.disconnect()
    resizeObserver = null
    disposeRuntime()
  })

  /** Getters, so a reader follows the one value it shows. */
  const playbackState = {
    get ready() {
      return !loading[0]() && runtime() !== null
    },
    get diagnostics() {
      return diagnostics[0]()
    },
    get particleCount() {
      return particleCount[0]()
    },
    get playing() {
      return playing[0]()
    },
    get time() {
      return previewTime[0]()
    },
    get elapsed() {
      return elapsed[0]()
    },
    get duration() {
      return duration()
    },
    get cameraView() {
      return cameraView[0]()
    },
    get projection() {
      return projection[0]()
    },
    // A linked effect's texture is looked up when its recipe opens.
    get texturePath() {
      return props.part ? null : shownTexture[0]()
    }
  }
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
    getCamera,
    getParticlePlaybackState: () => playbackState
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
    saveCamera,
    exposed
  }
}

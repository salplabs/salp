import type { ParticleRuntime } from '@salplabs/particle-renderer'
import type { ParticleDiagnostic } from '@salplabs/particle-renderer/core'
import { createParticlePreviewSource } from './particlePreviewSource'
import {
  untrack,
  createEffect,
  createSignal,
  createMemo,
  createStore,
  onCleanup
} from '@solidjs/signals'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import type { FeatureRuntime } from '~/workbench/studio/runtime/featureRuntime'
import { copyParticlePreviewSettings, DEFAULT_PARTICLE_PREVIEW_SETTINGS } from '../types'
import { createParticlePreviewCamera } from './particlePreviewCamera'
import type { CameraSnapshot, ParticlePreviewPanelProps } from './particlePreviewContracts'
import { createParticlePreviewMount } from './particlePreviewMount'
import { createParticlePreviewPlayback } from './particlePreviewPlayback'
export type { ParticlePreviewPanelInput } from './particlePreviewContracts'
export function createParticlePreviewPanel(
  props: ParticlePreviewPanelProps,
  features: FeatureRuntime
) {
  const [error, setError] = createSignal<string | null>(null)
  const [localSettings, setLocalSettings] = createStore({ ...DEFAULT_PARTICLE_PREVIEW_SETTINGS })
  // What the last frame showed. The runtime's own values change without telling anyone.
  const [elapsed, setElapsed] = createSignal(0)
  const [particleCount, setParticleCount] = createSignal(0)
  const [diagnostics, setDiagnostics] = createSignal<readonly ParticleDiagnostic[]>([], {
    equals: jsonEquals
  })
  const [shownTexture, setShownTexture] = createSignal<string | null>(null)
  const previewSettings = createMemo(() =>
    copyParticlePreviewSettings({ ...localSettings, ...props.previewSettings })
  )
  const runtimeSession = features.preview(() => props.previewResource)
  const runtime = runtimeSession.snapshot
  const viewport = createParticlePreviewCamera(
    props,
    previewSettings,
    runtime,
    () => (features.viewState()?.camera ?? null) as CameraSnapshot | null
  )
  const {
    canvasHostRef,
    setCanvasHostRef,
    cameraView,
    projection,
    cameraQuaternion,
    setCameraView,
    setProjection,
    toggleProjection,
    frameAll,
    requestFrame,
    getCamera
  } = viewport
  createEffect(
    () => props.isPanelShown?.() !== false,
    shown => {
      if (shown) requestFrame()
    },
    { defer: true }
  )
  const playback = createParticlePreviewPlayback(props, runtimeSession, requestFrame, setError)
  const { playing, previewTime, setPreviewTime, duration } = playback
  const source = createParticlePreviewSource(
    props,
    features.document,
    runtimeSession,
    playback.setPreviewDuration,
    requestFrame,
    setError
  )
  const { status, missing, updateParticleSource } = source

  function publishFrame(active: ParticleRuntime | null) {
    let count = 0
    if (active) for (const effect of active.effects) count += effect.activeParticleCount
    setParticleCount(count)
    const effect = active?.effects.values().next().value
    setPreviewTime(effect?.timeSeconds ?? 0)
    setElapsed(effect?.elapsedTimeSeconds ?? 0)
    setDiagnostics(active?.diagnostics ?? [])
    setShownTexture(source.texturePath)
  }

  function setDisplay(key: 'showGrid' | 'showAxes' | 'showEmitterShape', value: boolean) {
    setLocalSettings(draft => {
      draft[key] = value
    })
  }

  const { mountPreview, loading, disposeRuntime } = createParticlePreviewMount({
    props,
    playback,
    viewport,
    previewSettings,
    runtimeSession,
    source,
    setError,
    publishFrame
  })

  createEffect(
    () => ({ path: props.path, context: props.context, host: canvasHostRef() }),
    () => {
      void untrack(() => mountPreview())
    }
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
  // What else a frame shows besides the effect itself.
  createEffect(
    () => [
      playing(),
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
    disposeRuntime()
  })

  /** Getters, so a reader follows the one value it shows. */
  const playbackState = {
    get ready() {
      return !loading() && runtime() !== null
    },
    get diagnostics() {
      return diagnostics()
    },
    get particleCount() {
      return particleCount()
    },
    get playing() {
      return playing()
    },
    get time() {
      return previewTime()
    },
    get elapsed() {
      return elapsed()
    },
    get duration() {
      return duration()
    },
    get cameraView() {
      return cameraView()
    },
    get projection() {
      return projection()
    },
    // A linked effect's texture is looked up when its recipe opens.
    get texturePath() {
      return props.part ? null : shownTexture()
    }
  }
  const exposed = {
    park: () => viewport.current?.renderer.park() ?? 0,
    reload: () => mountPreview(),
    ...playback.commands,
    setCameraView,
    setProjection,
    toggleProjection,
    frameAll,
    getCamera,
    getParticlePlaybackState: () => playbackState
  }

  return {
    canvasHostRef,
    setCanvasHostRef,
    cameraQuaternion,
    projection,
    setCameraView,
    toggleProjection,
    frameAll,
    setDisplay,
    loading,
    error,
    status,
    missing,
    playing,
    cameraView,
    previewSettings,
    marker: viewport.marker,
    updateParticleSource,
    saveCamera,
    exposed
  }
}

import {
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  onSettled,
  runWithOwner,
  until,
  untrack
} from '@solidjs/signals'
import { createTrailingDebouncer, type GeometryEntry } from '@salplabs/editor-model'
import type { ModelMaterialContext } from '@salplabs/model-viewer/editor'
import {
  resolvePreviewColorMode,
  watchPreviewColorMode,
  type PreviewColorMode
} from '~/workbench/preview/previewColorMode'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import { loadModelViewer } from '../../loadModelViewer'
import type { EditorControls } from './editorControls'
import { EMPTY_GEOMETRY, type PreviewSubject } from './subject'
import type { PreviewTint } from './tint'
import type { SavedCamera, ViewerHandle, PreviewHost } from './types'

/** The canvas and the WebGL viewer in it: its creation, size, color mode and camera. */
export function createPreviewViewer(
  { props, callbacks, runtime, viewerSession }: PreviewHost,
  {
    subject: { setError, drawnGeometryNow },
    tint: { applyViewerBiomeTint },
    controls: { configureEditorControls }
  }: { subject: PreviewSubject; tint: PreviewTint; controls: EditorControls }
) {
  const owner = getOwner()
  const moduleLifetime = new AbortController()
  onCleanup(() => moduleLifetime.abort())
  const viewerModule = createMemo(() => loadModelViewer())
  let canvasHost: HTMLElement | undefined
  const [canvasRef, setCanvasRef] = createSignal<HTMLCanvasElement | null>(null)
  let resizeObserver: ResizeObserver | null = null
  let resizeDebouncer: ReturnType<typeof createTrailingDebouncer> | null = null
  let stopColorMode: (() => void) | undefined
  const [previewColorMode, setPreviewColorMode] =
    createSignal<PreviewColorMode>(resolvePreviewColorMode())
  /** What the viewer was opened for. */
  let mounted: { path: string; seed: string | null; context: ModelPreviewContext | null } | null =
    null

  /**
   * The runtime changes while the viewer draws, and tells nobody. Whoever reads from it follows
   * this, which reports drawn frames at most every 150 ms, and none while the model stands still.
   */
  const [followRuntime, reportFrame] = createSignal<void>(undefined, { equals: false })
  let reporting: ReturnType<typeof setTimeout> | undefined
  const onRender = () => {
    reporting ??= setTimeout(() => {
      reporting = undefined
      reportFrame()
    }, 150)
  }
  onCleanup(() => clearTimeout(reporting))

  function syncPreviewColorMode() {
    const next = resolvePreviewColorMode()
    if (next === previewColorMode()) return
    setPreviewColorMode(next)
    viewerSession.snapshot()?.setColorMode?.(next)
  }

  /**
   * Replace the canvas element so a full remount gets a clean WebGL context
   * (dispose alone may leave the old context counted by the browser).
   */
  function replaceCanvas(): HTMLCanvasElement | null {
    const host = canvasHost
    if (!host) {
      return null
    }
    const next = document.createElement('canvas')
    next.className = 'block h-full w-full min-h-0'
    host.replaceChildren(next)
    setCanvasRef(next)
    return next
  }

  /** What the next viewer of this model needs to look from here. */
  function cameraToKeep(): SavedCamera | undefined {
    const viewport = viewerSession.snapshot()?.getViewport?.()
    if (!viewport || !mounted) return
    const overlayOnly = drawnGeometryNow() === EMPTY_GEOMETRY
    // What stands in for a model that loads again must not replace the camera of the model.
    if (overlayOnly && savedCamera()?.overlayOnly === false) return
    return { path: mounted.path, seed: mounted.seed, overlayOnly, viewport }
  }

  function savedCamera() {
    const saved = untrack(runtime.viewState)?.modelCamera as SavedCamera | undefined
    return saved && saved.path === mounted?.path && saved.seed === mounted.seed ? saved : undefined
  }

  function canvasSize(): { width: number; height: number } {
    const canvas = canvasRef()
    const rect = canvas?.parentElement?.getBoundingClientRect()
    return {
      width: Math.max(1, Math.floor(rect?.width ?? 480)),
      height: Math.max(1, Math.floor(rect?.height ?? 360))
    }
  }

  let pending: ViewerHandle | undefined
  function discardPending() {
    const instance = pending
    pending = undefined
    instance?.dispose()
  }

  /** Create the WebGL viewer once; later switches reuse the same context. */
  async function ensureViewer(
    geo: GeometryEntry,
    textureUrl: string,
    generation: number,
    materialContext?: ModelMaterialContext
  ): Promise<ViewerHandle | null> {
    const existing = viewerSession.snapshot()
    if (existing) {
      return existing
    }
    const canvas = canvasRef()
    if (!canvas || !viewerSession.isCurrent(generation)) {
      return null
    }
    const { ModelEditorViewport } = await runWithOwner(owner, () =>
      until(viewerModule, { signal: moduleLifetime.signal })
    )
    if (!viewerSession.isCurrent(generation)) {
      return null
    }
    const { width, height } = canvasSize()
    discardPending()
    const instance = new ModelEditorViewport(canvas, geo, textureUrl, {
      // Outlines and wireframes alias badly on 1x displays; high-DPI screens
      // are already supersampled by the pixel ratio.
      antialias: window.devicePixelRatio < 2,
      width,
      height,
      colorMode: previewColorMode(),
      transparentBackground: true,
      materialContext,
      onRender,
      isShown: runtime.isShown,
      onLost: () => {
        // Geometry switches advance the generation but keep the same viewer.
        if (
          viewerSession.snapshot() === instance ||
          (pending === instance && viewerSession.isCurrent(generation))
        )
          setError('The graphics card stopped responding. Close and reopen this file to see it.')
      }
    })
    pending = instance
    try {
      await instance.loadedModel
      if (pending !== instance || !viewerSession.isCurrent(generation)) return null
      instance.setColorMode?.(previewColorMode())
      applyViewerBiomeTint(instance)
      instance.setCoordinateOverlays?.(props.coordinateOverlays ?? [])
      instance.positionCamera()
      // attach takes ownership even when it rejects a stale generation.
      pending = undefined
      if (!viewerSession.attach(instance, generation)) return null
    } finally {
      if (pending === instance) discardPending()
    }
    // Layout may not be final on first paint — resize once the host has dimensions.
    requestAnimationFrame(() => {
      if (!viewerSession.isCurrent(generation) || viewerSession.snapshot() !== instance) {
        return
      }
      const size = canvasSize()
      instance.setSize(size.width, size.height)
      instance.requestRendering(true)
    })
    configureEditorControls()
    // After the settings, whose projection can be the one of an item that was shown.
    const saved = savedCamera()
    if (saved?.overlayOnly === (geo === EMPTY_GEOMETRY)) instance.setViewport?.(saved.viewport)
    instance.addCameraListener?.(state => callbacks.onCameraChange?.(state))
    callbacks.onModelReady?.()
    return instance
  }

  function resizeViewer() {
    const current = viewerSession.snapshot()
    if (!current) {
      return
    }
    const { width, height } = canvasSize()
    current.setSize(width, height)
  }

  /**
   * Moves the canvas into `host`. The editable and read-only views use different elements for it.
   */
  function attachCanvasHost(host: HTMLElement) {
    canvasHost = host
    const canvas = untrack(canvasRef)
    if (canvas) host.replaceChildren(canvas)
    resizeObserver?.disconnect()
    resizeObserver?.observe(host)
  }

  function onResize() {
    // Resize right away so a panel opening never shows a stretched or cropped
    // frame; the trailing pass settles any drag-resize in progress.
    resizeViewer()
    resizeDebouncer ??= createTrailingDebouncer(resizeViewer, 100)
    resizeDebouncer.schedule()
  }

  onSettled(() =>
    untrack(() => {
      const host = canvasHost
      if (typeof ResizeObserver !== 'undefined' && host) {
        resizeObserver = new ResizeObserver(() => onResize())
        resizeObserver.observe(host)
      }
      stopColorMode = watchPreviewColorMode(syncPreviewColorMode)
      syncPreviewColorMode()
    })
  )
  onCleanup(() => {
    resizeObserver?.disconnect()
    resizeDebouncer?.cancel()
    stopColorMode?.()
  })
  return {
    canvasRef,
    replaceCanvas,
    attachCanvasHost,
    ensureViewer,
    discardPending,
    cameraToKeep,
    followRuntime,
    mountedNow: () => mounted,
    setMounted(next: NonNullable<typeof mounted>) {
      mounted = next
    }
  }
}
export type PreviewViewer = ReturnType<typeof createPreviewViewer>

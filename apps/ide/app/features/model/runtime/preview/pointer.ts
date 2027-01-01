import { createEffect, createSignal } from '@solidjs/signals'
import { cloneImageData } from '@salplabs/asset-source/imageData'
import { sameImageDataContent } from '~/features/texture/textureResourceValues'
import { createModelPaint, type Rgba } from '../../modelPaint'
import { paintablePath, type FileEdits } from './fileEdits'
import type { PreviewScene } from './scene'
import type { PreviewSubject } from './subject'
import type { PreviewHost } from './types'
import type { PreviewViewer } from './viewer'

/** What a press in the viewport does: paint with the brush, or select what is under the pointer. */
export function createPreviewPointer(
  { props, callbacks, viewerSession }: PreviewHost,
  {
    subject: { geometry },
    stage: { canvasRef },
    scene: { liveTexture, refreshTextureFromDocument },
    files: { fileHistory, setFileEditNotice }
  }: { subject: PreviewSubject; stage: PreviewViewer; scene: PreviewScene; files: FileEdits }
) {
  /** The brush painting on the model, or null when the viewport selects and orbits. */
  const [brush, writeBrush] = createSignal<{ color: Rgba; size: number } | null>(null)
  const paint = createModelPaint({
    texelAt: (clientX, clientY) => {
      const viewer = viewerSession.snapshot()
      const hit = viewer?.texelAt?.(clientX, clientY)
      // Faces drawing their own material instance texture are not the base texture.
      if (!hit || viewer?.getModel?.()?.instanceHasOwnTexture?.(hit.materialInstance)) return null
      return hit.texel
    },
    load: async previousSave => {
      const { context, files } = props
      const isCurrent = () => context === props.context && files === props.files
      const path = liveTexture()?.path
      if (!context || !path || !paintablePath(path, files)) return null
      const width = Number(geometry()?.description?.texture_width)
      await previousSave
      if (!isCurrent()) return null
      const image = await fileHistory.readTexture(path).catch(() => null)
      if (!image || !isCurrent()) return null
      return {
        path,
        image,
        isCurrent,
        scale: width ? image.width / width : 1,
        before: cloneImageData(image)
      }
    },
    show: (target, dirty) => {
      if (target.isCurrent() && liveTexture()?.path === target.path)
        viewerSession.snapshot()?.getModel?.()?.setTextureImage?.(target.image, dirty)
    },
    // Each stroke is one undo step of the texture file.
    save: async target => {
      if (!target.isCurrent()) return
      const before = target.before
      const after = cloneImageData(target.image)
      target.before = after
      try {
        await fileHistory.editTexture(target.path, current => {
          if (!sameImageDataContent(before, current))
            throw new Error(`${target.path} changed since; the stroke was not kept.`)
          return after
        })
        if (target.isCurrent()) setFileEditNotice(null)
      } catch (cause) {
        if (!target.isCurrent()) return
        setFileEditNotice(cause instanceof Error ? cause.message : String(cause))
        paint.reset()
        if (liveTexture()?.path === target.path) await refreshTextureFromDocument(target.path)
      }
    }
  })
  // A reloaded texture (another editor, or this brush's own save) is read again.
  createEffect(
    () => [props.context, props.files, liveTexture()?.url],
    () => paint.reset(),
    { defer: true }
  )

  /** Paint while the primary button is held; the stroke is one edit once it is released. */
  function startStroke(event: PointerEvent) {
    const current = brush()
    if (!current) return
    event.preventDefault()
    event.stopPropagation()
    const path = liveTexture()?.path
    const { context, files } = props
    const dab = (next: PointerEvent) => {
      if (context === props.context && files === props.files && path === liveTexture()?.path)
        void paint.dab(next.clientX, next.clientY, current.size, current.color)
    }
    const end = () => {
      window.removeEventListener('pointermove', dab, true)
      window.removeEventListener('pointerup', end, true)
      window.removeEventListener('pointercancel', end, true)
      void paint.end()
    }
    window.addEventListener('pointermove', dab, true)
    window.addEventListener('pointerup', end, true)
    window.addEventListener('pointercancel', end, true)
    dab(event)
  }

  /** Pointer-down position, so an orbit/pan drag never ends in a selection click. */
  let pointerDownAt: { x: number; y: number } | null = null
  const CLICK_DRAG_TOLERANCE_PX = 4

  function onViewportPointerDown(event: PointerEvent) {
    // The canvas is not focusable; focus the viewport so editor shortcuts
    // (arrow nudges, tool keys) leave whatever list or input had focus.
    const canvas = canvasRef()
    if (brush() && event.button === 0 && event.target === canvas) {
      pointerDownAt = null
      startStroke(event)
      return
    }
    if (event.target === canvas)
      (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true })
    pointerDownAt =
      event.button === 0 && event.target === canvas ? { x: event.clientX, y: event.clientY } : null
  }

  function onViewportClick(event: MouseEvent) {
    if (event.button !== 0 || !props.editTool) return
    if (event.target !== canvasRef()) return
    const start = pointerDownAt
    pointerDownAt = null
    // A click whose press began elsewhere (e.g. a HUD menu that closed on
    // pointerdown) must not select or clear anything in the scene.
    if (!start) return
    const viewer = viewerSession.snapshot()
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > CLICK_DRAG_TOLERANCE_PX) {
      // The pointer travelled: this click ends a camera drag. A gizmo drag
      // still has to be consumed so it cannot leak into the next click.
      viewer?.consumeTransformInteraction()
      return
    }
    // TransformControls handles pointer input on the same WebGL canvas. Let an
    // axis/ring interaction win over the model behind it; all other canvas clicks
    // are ordinary selection clicks in the combined Select mode.
    if (viewer?.consumeTransformInteraction()) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    callbacks.onViewportSelect?.(viewer?.pick(event.clientX, event.clientY) ?? null, {
      additive: event.shiftKey || event.metaKey || event.ctrlKey
    })
    event.preventDefault()
  }

  return {
    onViewportPointerDown,
    onViewportClick,
    exposed: {
      /** The brush painting on the model, or null. */
      brush: () => brush(),
      setBrush: (next: { color: Rgba; size: number } | null) => {
        writeBrush(next)
        if (!next) void paint.end()
      },
      canPaint: () => {
        const path = liveTexture()?.path
        return !!path && paintablePath(path, props.files)
      }
    }
  }
}

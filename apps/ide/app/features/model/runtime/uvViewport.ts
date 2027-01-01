import { createMemo, type Accessor, type Setter } from '@solidjs/signals'
import { type CSSProperties } from './runtime'

/** Default zoom in CSS pixels per geometry texel, sized for readable large UV maps. */
export const DEFAULT_UV_PX_PER_TEXEL = 4
export const UV_PX_PER_TEXEL_MIN = 1
export const UV_PX_PER_TEXEL_MAX = 32

export type UvViewportOptions = {
  textureWidth: Accessor<number>
  textureHeight: Accessor<number>
  uvPxPerTexel: Accessor<number>
  setUvPxPerTexel: Setter<number>
  getViewport: () => HTMLElement | null
}

export function createUvViewport(options: UvViewportOptions) {
  const uvPxPerTexel = options.uvPxPerTexel
  const setUvPxPerTexel = options.setUvPxPerTexel
  const uvWorkspaceStyle = createMemo<CSSProperties>(() => ({
    width: `${Math.max(1, options.textureWidth()) * uvPxPerTexel()}px`,
    height: `${Math.max(1, options.textureHeight()) * uvPxPerTexel()}px`
  }))
  const uvGridStyle = createMemo<CSSProperties>(() => {
    const cell = uvPxPerTexel()
    return {
      backgroundSize: `${cell}px ${cell}px`,
      backgroundImage:
        'linear-gradient(to right, rgb(136 136 136 / 0.28) 1px, transparent 1px), linear-gradient(to bottom, rgb(136 136 136 / 0.28) 1px, transparent 1px)'
    }
  })

  function setUvZoom(next: number) {
    const accepted = Math.min(UV_PX_PER_TEXEL_MAX, Math.max(UV_PX_PER_TEXEL_MIN, Math.round(next)))
    setUvPxPerTexel(accepted)
    return accepted
  }

  function zoomUv(delta: number) {
    setUvZoom(uvPxPerTexel() + delta)
  }

  function resetUvZoom() {
    setUvZoom(DEFAULT_UV_PX_PER_TEXEL)
  }

  /** Zoom so the whole texture fits the map as it is sized now. */
  function fitUvZoom(viewport: HTMLElement | null = options.getViewport()) {
    if (!viewport) return resetUvZoom()
    const fit = Math.floor(
      Math.min(
        (viewport.clientWidth - 2) / Math.max(1, options.textureWidth()),
        (viewport.clientHeight - 2) / Math.max(1, options.textureHeight())
      )
    )
    setUvZoom(Math.max(UV_PX_PER_TEXEL_MIN, fit))
  }

  /** Keep the texel under the cursor stable while ctrl/cmd-wheel zooming. */
  let uvWheel = 0
  function onUvWheel(event: WheelEvent) {
    const viewport = options.getViewport()
    if (!(event.metaKey || event.ctrlKey)) return
    event.preventDefault()
    const before = uvPxPerTexel()
    // A pinch is many small steps, and a notch of a wheel is a single large one.
    if (uvWheel * event.deltaY < 0) uvWheel = 0
    uvWheel += event.deltaY
    if (Math.abs(uvWheel) < (event.deltaMode ? 1 : 20)) return
    const accepted = setUvZoom(before - Math.sign(uvWheel))
    uvWheel = 0
    if (!viewport || before === accepted) return
    const rect = viewport.getBoundingClientRect()
    const x = event.clientX - rect.left + viewport.scrollLeft
    const y = event.clientY - rect.top + viewport.scrollTop
    const scale = accepted / before
    viewport.scrollLeft = x * scale - (event.clientX - rect.left)
    viewport.scrollTop = y * scale - (event.clientY - rect.top)
  }

  let pan: { id: number; x: number; y: number } | null = null

  function onUvViewportPointerDown(event: PointerEvent) {
    // Middle mouse, or Alt+left, pans the zoomed UV map.
    if (event.button === 1 || (event.button === 0 && event.altKey)) {
      const viewport = options.getViewport()
      if (!viewport) return
      event.preventDefault()
      pan = { id: event.pointerId, x: event.clientX, y: event.clientY }
      viewport.setPointerCapture(event.pointerId)
    }
  }

  function onUvViewportPointerMove(event: PointerEvent) {
    if (pan?.id !== event.pointerId) return
    const viewport = options.getViewport()
    if (!viewport) return
    viewport.scrollLeft -= event.clientX - pan.x
    viewport.scrollTop -= event.clientY - pan.y
    pan.x = event.clientX
    pan.y = event.clientY
  }

  function onUvViewportPointerUp(event: PointerEvent) {
    if (pan?.id !== event.pointerId) return
    const viewport = options.getViewport()
    if (viewport?.hasPointerCapture(event.pointerId))
      viewport.releasePointerCapture(event.pointerId)
    pan = null
  }

  return {
    uvWorkspaceStyle,
    uvGridStyle,
    zoomUv,
    resetUvZoom,
    fitUvZoom,
    onUvWheel,
    onUvViewportPointerDown,
    onUvViewportPointerMove,
    onUvViewportPointerUp
  }
}

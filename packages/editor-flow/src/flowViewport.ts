export type FlowViewport = {
  x: number
  y: number
  scale: number
}

export const FLOW_MIN_SCALE = 0.1
export const FLOW_MAX_SCALE = 2

export function clampFlowScale(scale: number): number {
  return Math.min(FLOW_MAX_SCALE, Math.max(FLOW_MIN_SCALE, scale))
}

/** Pan the graph opposite to the user's scroll direction. */
export function panFlowViewport(
  viewport: FlowViewport,
  deltaX: number,
  deltaY: number
): FlowViewport {
  return {
    ...viewport,
    x: viewport.x - deltaX,
    y: viewport.y - deltaY
  }
}

/** Zoom around the pointer so Cmd/Ctrl + wheel does not lose the content under it. */
export function zoomFlowViewport(
  viewport: FlowViewport,
  deltaY: number,
  anchor: { x: number; y: number },
  sensitivity = 0.0015
): FlowViewport {
  const nextScale = clampFlowScale(viewport.scale * Math.exp(-deltaY * sensitivity))
  if (nextScale === viewport.scale) return viewport
  const worldX = (anchor.x - viewport.x) / viewport.scale
  const worldY = (anchor.y - viewport.y) / viewport.scale
  return {
    x: anchor.x - worldX * nextScale,
    y: anchor.y - worldY * nextScale,
    scale: nextScale
  }
}

/** Place a newly-created graph item inside the current visible world bounds. */
export function visibleFlowPosition(
  viewport: FlowViewport,
  canvas: { width: number; height: number },
  size: { width: number; height: number },
  index = 0,
  padding = 24
): { x: number; y: number } {
  const visibleLeft = -viewport.x / viewport.scale + padding
  const visibleTop = -viewport.y / viewport.scale + padding
  const visibleRight = (canvas.width - viewport.x) / viewport.scale - padding - size.width
  const visibleBottom = (canvas.height - viewport.y) / viewport.scale - padding - size.height
  const maxX = Math.max(visibleLeft, visibleRight)
  const maxY = Math.max(visibleTop, visibleBottom)
  const availableWidth = Math.max(0, maxX - visibleLeft)
  const columns = Math.max(1, Math.min(3, Math.floor(availableWidth / 180) + 1))
  const column = index % columns
  const row = Math.floor(index / columns)
  const centeredX = visibleLeft + availableWidth / 2
  const centeredY = visibleTop + Math.max(0, maxY - visibleTop) / 2
  const candidateX = centeredX + (column - (columns - 1) / 2) * 180
  const candidateY = centeredY + row * 100
  return {
    x: Math.min(maxX, Math.max(visibleLeft, candidateX)),
    y: Math.min(maxY, Math.max(visibleTop, candidateY))
  }
}

/** Set an absolute zoom while keeping the world point under `anchor` fixed. */
export function zoomFlowViewportTo(
  viewport: FlowViewport,
  scale: number,
  anchor: { x: number; y: number }
): FlowViewport {
  const nextScale = clampFlowScale(scale)
  if (nextScale === viewport.scale) return viewport
  const worldX = (anchor.x - viewport.x) / viewport.scale
  const worldY = (anchor.y - viewport.y) / viewport.scale
  return { x: anchor.x - worldX * nextScale, y: anchor.y - worldY * nextScale, scale: nextScale }
}

/** Fit world bounds into the canvas, never magnifying beyond `maxScale`. */
export function fitFlowViewport(
  bounds: { x: number; y: number; width: number; height: number },
  canvas: { width: number; height: number },
  padding = 40,
  maxScale = 1.25
): FlowViewport {
  const width = Math.max(1, bounds.width)
  const height = Math.max(1, bounds.height)
  const scale = clampFlowScale(
    Math.min(maxScale, (canvas.width - padding * 2) / width, (canvas.height - padding * 2) / height)
  )
  return {
    x: (canvas.width - width * scale) / 2 - bounds.x * scale,
    y: (canvas.height - height * scale) / 2 - bounds.y * scale,
    scale
  }
}

/** World rectangle currently visible in the canvas, grown by `margin` screen pixels. */
export function visibleFlowWorldRect(
  viewport: FlowViewport,
  canvas: { width: number; height: number },
  margin = 0
) {
  return {
    x: (-viewport.x - margin) / viewport.scale,
    y: (-viewport.y - margin) / viewport.scale,
    width: (canvas.width + margin * 2) / viewport.scale,
    height: (canvas.height + margin * 2) / viewport.scale
  }
}

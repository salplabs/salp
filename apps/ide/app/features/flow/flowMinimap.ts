export type FlowMinimapItem = {
  id: string
  x: number
  y: number
  width: number
  height: number
  color: string
  kind: 'node' | 'group'
  selected?: boolean
}

export type FlowViewport = { x: number; y: number; scale: number }
type FlowSize = { width: number; height: number }

type FlowMinimapGeometry = {
  bounds: { left: number; top: number; right: number; bottom: number }
  scale: number
  offsetX: number
  offsetY: number
}

const MIN_WORLD_SIZE = 1

export function flowViewportWorldRect(viewport: FlowViewport, canvas: FlowSize) {
  const scale = Number.isFinite(viewport.scale) && viewport.scale > 0 ? viewport.scale : 1
  return {
    left: (0 - viewport.x) / scale,
    top: (0 - viewport.y) / scale,
    right: (canvas.width - viewport.x) / scale,
    bottom: (canvas.height - viewport.y) / scale
  }
}

/** Build one shared transform for overview nodes, viewport, and pointer input. */
export function flowMinimapGeometry(
  items: readonly FlowMinimapItem[],
  viewport: FlowViewport,
  canvas: FlowSize,
  minimap: FlowSize
): FlowMinimapGeometry {
  const padding = 9
  const viewportRect = flowViewportWorldRect(viewport, canvas)
  const rects = [
    viewportRect,
    ...items.map(item => ({
      left: item.x,
      top: item.y,
      right: item.x + item.width,
      bottom: item.y + item.height
    }))
  ]
  const bounds = {
    left: Math.min(...rects.map(rect => rect.left)),
    top: Math.min(...rects.map(rect => rect.top)),
    right: Math.max(...rects.map(rect => rect.right)),
    bottom: Math.max(...rects.map(rect => rect.bottom))
  }
  const worldWidth = Math.max(MIN_WORLD_SIZE, bounds.right - bounds.left)
  const worldHeight = Math.max(MIN_WORLD_SIZE, bounds.bottom - bounds.top)
  const availableWidth = Math.max(MIN_WORLD_SIZE, minimap.width - padding * 2)
  const availableHeight = Math.max(MIN_WORLD_SIZE, minimap.height - padding * 2)
  const scale = Math.min(availableWidth / worldWidth, availableHeight / worldHeight)
  const contentWidth = worldWidth * scale
  const contentHeight = worldHeight * scale
  return {
    bounds,
    scale,
    offsetX: padding + (availableWidth - contentWidth) / 2 - bounds.left * scale,
    offsetY: padding + (availableHeight - contentHeight) / 2 - bounds.top * scale
  }
}

export function flowMinimapPoint(world: { x: number; y: number }, geometry: FlowMinimapGeometry) {
  return {
    x: world.x * geometry.scale + geometry.offsetX,
    y: world.y * geometry.scale + geometry.offsetY
  }
}

export function flowWorldPoint(
  minimapPoint: { x: number; y: number },
  geometry: FlowMinimapGeometry
) {
  return {
    x: (minimapPoint.x - geometry.offsetX) / geometry.scale,
    y: (minimapPoint.y - geometry.offsetY) / geometry.scale
  }
}

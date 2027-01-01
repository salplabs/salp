import type { Model } from '../model'
import {
  BoxGeometry,
  BufferGeometry,
  EdgesGeometry,
  GridHelper,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  SphereGeometry,
  Vector3,
  type Scene
} from '@salplabs/scene'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '@salplabs/particle-renderer/core'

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

function modelUnits([x, y, z]: [number, number, number]): [number, number, number] {
  const scale = BEDROCK_MODEL_UNITS_PER_BLOCK
  return [x * scale, y * scale, z * scale]
}

export function disposeGuide(root: Group | LineSegments | null | undefined) {
  if (!root) return
  root.removeFromParent()
  root.traverse(object => {
    if (!(object instanceof Mesh || object instanceof LineSegments)) return
    object.geometry.dispose()
    if (Array.isArray(object.material)) {
      for (const material of object.material) material.dispose()
    } else object.material.dispose()
  })
}

export function coordinateOverlays(overlays: readonly ModelPreviewOverlay[]) {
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
      point.position.set(...modelUnits(overlay.position))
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
      const sourceGeometry = new BoxGeometry(...modelUnits(overlay.size))
      const geometry = new EdgesGeometry(sourceGeometry)
      sourceGeometry.dispose()
      const lines = new LineSegments(geometry, material)
      lines.position.set(...modelUnits(overlay.position))
      lines.renderOrder = 1001
      root.add(lines)
      continue
    }

    const geometry = new BufferGeometry().setFromPoints([
      new Vector3(...modelUnits(overlay.start)),
      new Vector3(...modelUnits(overlay.end))
    ])
    const line = new LineSegments(geometry, material)
    line.renderOrder = 1001
    root.add(line)
  }
  return root
}

export function groundGrid(centerColor: number, gridColor: number) {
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
  const indicator = new LineSegments(indicatorGeometry, new LineBasicMaterial({ color: gridColor }))
  indicator.name = '#ground-grid-north'
  indicator.position.y = -0.005
  indicator.renderOrder = -1
  indicator.raycast = () => {}
  root.add(indicator)

  return root
}

/** The outline of one block around the origin, where display transforms place items. */
export function createDisplayFrame(scene: Scene, color: number): LineSegments {
  const units = BEDROCK_MODEL_UNITS_PER_BLOCK
  const box = new BoxGeometry(units, units, units)
  const frame = new LineSegments(
    new EdgesGeometry(box),
    new LineBasicMaterial({
      color,
      transparent: true,
      opacity: 0.6
    })
  )
  box.dispose()
  frame.name = '#item-display-frame'
  frame.raycast = () => {}
  scene.add(frame)
  return frame
}

export type OnionSkinOptions = {
  animationId: string
  layers: { time: number; color?: number; opacity?: number }[]
  /** When set, only outline meshes under these bone pivots. */
  bones?: string[] | null
}

export class OnionSkin extends Group {
  constructor(
    model: Model,
    readonly options: OnionSkinOptions
  ) {
    super()
    this.name = '#onion-skin'
    const boneFilter = options.bones?.length ? new Set(options.bones) : null
    for (const layer of options.layers) {
      const geometry = model.createOnionGeometry(options.animationId, layer.time, boneFilter)
      if (!geometry) continue
      const material = new LineBasicMaterial({
        color: layer.color ?? 0x38bdf8,
        transparent: true,
        opacity: layer.opacity ?? 0.45,
        depthTest: true
      })
      const lines = new LineSegments(geometry, material)
      const group = model.getGroup()
      group.updateWorldMatrix(true, false)
      lines.matrix.copy(group.matrixWorld)
      lines.matrixAutoUpdate = false
      this.add(lines)
    }
  }
}

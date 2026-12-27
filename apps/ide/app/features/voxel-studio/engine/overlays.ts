import type * as Three from 'three'
import type { VoxelRenderer } from './voxelRenderer'
import { boxSize, FACE_NORMALS, type Box, type Cell, type Face } from './studioTypes'

type SelectionHandle = { face: Face; point: Cell }

/** A labelled box drawn above the scene by document-specific editors. */
export type StudioAnnotation = {
  box: Box
  color: number
  /** Opacity of a translucent fill; omitted draws only the outline. */
  fill?: number
  /** Draw the outline through blocks as well (e.g. the hovered item). */
  xray?: boolean
  /** Unit vector of a short pointer drawn from the box center. */
  arrow?: Cell
  /** Arrow length from the box center in blocks (default 1.1). */
  arrowLength?: number
}

const MAX_ANNOTATIONS = 4096

const HANDLE_FACES: Face[] = ['west', 'east', 'down', 'up', 'north', 'south']
const MAX_GHOST_INSTANCES = 65_536

/** Corner index pairs of a box's twelve edges; bits 0–2 of a corner pick max x, y and z. */
const BOX_EDGES = [0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7] as const

/** Capacity that fits `count`, kept while it still fits and is not far too large. */
function poolCapacity(count: number, capacity: number, max = Infinity): number {
  if (count <= capacity && (capacity <= 4096 || count >= capacity / 8)) return capacity
  return count === 0 ? 0 : Math.min(max, Math.max(256, 2 ** Math.ceil(Math.log2(count))))
}

/** Scene helpers drawn above terrain: cursor, selection, previews, grid. */
export function createOverlays(renderer: VoxelRenderer) {
  const three = renderer.three
  const root = renderer.overlays

  function lineMaterial(color: number, opacity = 1, depthTest = true) {
    return new three.LineBasicMaterial({
      color,
      transparent: opacity < 1 || !depthTest,
      opacity,
      depthTest,
      depthWrite: false
    })
  }

  /**
   * One instanced draw call with a transform and color per instance. Matrices
   * start as identity, so callers write only the elements they change.
   */
  function createInstancePool(
    shape: Three.BufferGeometry,
    material: Three.Material,
    options: { renderOrder?: number; colorSize?: 3 | 4; max?: number; parent: Three.Object3D }
  ) {
    const colorSize = options.colorSize ?? 3
    let mesh: Three.InstancedMesh | null = null
    let color: Three.InstancedBufferAttribute | null = null
    let capacity = 0
    function release() {
      if (!mesh) return
      mesh.removeFromParent()
      mesh.geometry.dispose()
      mesh.dispose()
      mesh = null
      color = null
    }
    return {
      /** Buffers for at least `count` instances, or null when there are none to draw. */
      begin(count: number) {
        const next = poolCapacity(count, capacity, options.max)
        if (next !== capacity) {
          release()
          capacity = next
          if (capacity > 0) {
            const geometry = shape.clone()
            color = new three.InstancedBufferAttribute(
              new Float32Array(capacity * colorSize),
              colorSize
            )
            geometry.setAttribute('color', color)
            mesh = new three.InstancedMesh(geometry, material, capacity)
            const matrices = mesh.instanceMatrix.array
            for (let index = 0; index < matrices.length; index += 16)
              matrices[index] =
                matrices[index + 5] =
                matrices[index + 10] =
                matrices[index + 15] =
                  1
            mesh.renderOrder = options.renderOrder ?? 0
            mesh.frustumCulled = false
            options.parent.add(mesh)
          }
        }
        return mesh && count > 0
          ? { matrices: mesh.instanceMatrix.array, colors: color!.array }
          : null
      },
      /** Upload and draw the first `count` instances. */
      commit(count: number) {
        if (!mesh || !color) return
        mesh.count = count
        mesh.visible = count > 0
        uploadRange(mesh.instanceMatrix, count * 16)
        uploadRange(color, count * colorSize)
      },
      dispose() {
        release()
        capacity = 0
      }
    }
  }

  /** One draw call of colored line segments; two vertices per segment. */
  function createLinePool(
    material: Three.LineBasicMaterial,
    options: { renderOrder?: number; parent: Three.Object3D }
  ) {
    const lines = new three.LineSegments(new three.BufferGeometry(), material)
    lines.renderOrder = options.renderOrder ?? 0
    lines.frustumCulled = false
    lines.visible = false
    options.parent.add(lines)
    let capacity = 0
    let position = new three.BufferAttribute(new Float32Array(0), 3)
    let color = new three.BufferAttribute(new Float32Array(0), 3)
    return {
      begin(vertices: number) {
        const next = poolCapacity(vertices, capacity)
        if (next !== capacity) {
          capacity = next
          lines.geometry.dispose()
          lines.geometry = new three.BufferGeometry()
          position = new three.BufferAttribute(new Float32Array(capacity * 3), 3)
          color = new three.BufferAttribute(new Float32Array(capacity * 3), 3)
          lines.geometry.setAttribute('position', position)
          lines.geometry.setAttribute('color', color)
        }
        return { positions: position.array, colors: color.array }
      },
      commit(vertices: number) {
        lines.visible = vertices > 0
        lines.geometry.setDrawRange(0, vertices)
        uploadRange(position, vertices * 3)
        uploadRange(color, vertices * 3)
      },
      dispose() {
        lines.removeFromParent()
        lines.geometry.dispose()
      }
    }
  }

  function uploadRange(attribute: Three.BufferAttribute, count: number) {
    if (count === 0) return
    attribute.clearUpdateRanges()
    attribute.addUpdateRange(0, count)
    attribute.needsUpdate = true
  }

  const unitEdges = new three.EdgesGeometry(new three.BoxGeometry(1, 1, 1))

  // --- Hover cursor -------------------------------------------------------
  const cursor = new three.Group()
  cursor.renderOrder = 10
  const cursorLines = new three.LineSegments(unitEdges, lineMaterial(0xffffff, 0.95))
  const cursorHidden = new three.LineSegments(unitEdges, lineMaterial(0xffffff, 0.25, false))
  const faceMaterial = new three.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.18,
    depthWrite: false,
    side: three.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2
  })
  const facePlane = new three.Mesh(new three.PlaneGeometry(1, 1), faceMaterial)
  cursor.add(cursorHidden, cursorLines, facePlane)
  cursor.visible = false
  root.add(cursor)

  function setCursor(box: Box | null, face: Face | null, color = 0xffffff) {
    if (!box) {
      cursor.visible = false
      return
    }
    const size = boxSize(box)
    cursor.visible = true
    cursorLines.position.set(box.min.x + size.x / 2, box.min.y + size.y / 2, box.min.z + size.z / 2)
    cursorLines.scale.set(size.x + 0.01, size.y + 0.01, size.z + 0.01)
    cursorHidden.position.copy(cursorLines.position)
    cursorHidden.scale.copy(cursorLines.scale)
    ;(cursorLines.material as Three.LineBasicMaterial).color.setHex(color)
    ;(cursorHidden.material as Three.LineBasicMaterial).color.setHex(color)
    faceMaterial.color.setHex(color)
    facePlane.visible = !!face
    if (face) {
      const normal = FACE_NORMALS[face]
      const center = cursorLines.position
      facePlane.position.set(
        center.x + normal.x * (size.x / 2 + 0.006),
        center.y + normal.y * (size.y / 2 + 0.006),
        center.z + normal.z * (size.z / 2 + 0.006)
      )
      facePlane.rotation.set(0, 0, 0)
      if (normal.x) facePlane.rotation.y = Math.PI / 2
      if (normal.y) facePlane.rotation.x = Math.PI / 2
      facePlane.scale.set(normal.x ? size.z : size.x, normal.y ? size.z : size.y, 1)
    }
  }

  // --- Selection ----------------------------------------------------------
  const selection = new three.Group()
  const selectionLines = new three.LineSegments(unitEdges, lineMaterial(0xfbbf24))
  const selectionHidden = new three.LineSegments(unitEdges, lineMaterial(0xfbbf24, 0.35, false))
  const selectionFill = new three.Mesh(
    new three.BoxGeometry(1, 1, 1),
    new three.MeshBasicMaterial({
      color: 0xfbbf24,
      transparent: true,
      opacity: 0.06,
      depthWrite: false
    })
  )
  const handleGeometry = new three.BoxGeometry(1, 1, 1)
  const handleMaterial = new three.MeshBasicMaterial({
    color: 0xfbbf24,
    depthTest: false,
    transparent: true,
    opacity: 0.95
  })
  const handleActiveMaterial = new three.MeshBasicMaterial({
    color: 0xffffff,
    depthTest: false,
    transparent: true
  })
  const handles = HANDLE_FACES.map(face => {
    const mesh = new three.Mesh(handleGeometry, handleMaterial)
    mesh.renderOrder = 20
    mesh.userData.face = face
    return mesh
  })
  selection.add(selectionFill, selectionHidden, selectionLines, ...handles)
  selection.visible = false
  root.add(selection)
  let selectionBox: Box | null = null
  let showHandles = false
  let activeHandle: Face | null = null

  function setSelection(box: Box | null, options: { handles?: boolean; color?: number } = {}) {
    selectionBox = box
    showHandles = !!options.handles
    if (!box) {
      selection.visible = false
      return
    }
    const color = options.color ?? 0xfbbf24
    ;(selectionLines.material as Three.LineBasicMaterial).color.setHex(color)
    ;(selectionHidden.material as Three.LineBasicMaterial).color.setHex(color)
    ;(selectionFill.material as Three.MeshBasicMaterial).color.setHex(color)
    handleMaterial.color.setHex(color)
    const size = boxSize(box)
    const center = {
      x: box.min.x + size.x / 2,
      y: box.min.y + size.y / 2,
      z: box.min.z + size.z / 2
    }
    selection.visible = true
    for (const object of [selectionLines, selectionHidden, selectionFill]) {
      object.position.set(center.x, center.y, center.z)
      object.scale.set(size.x + 0.02, size.y + 0.02, size.z + 0.02)
    }
    for (const handle of handles) {
      const normal = FACE_NORMALS[handle.userData.face as Face]
      handle.position.set(
        center.x + normal.x * (size.x / 2 + 0.02),
        center.y + normal.y * (size.y / 2 + 0.02),
        center.z + normal.z * (size.z / 2 + 0.02)
      )
      handle.visible = showHandles
      handle.material =
        handle.userData.face === activeHandle ? handleActiveMaterial : handleMaterial
    }
    scaleHandles()
  }

  function setActiveHandle(face: Face | null) {
    activeHandle = face
    if (selectionBox) setSelection(selectionBox, { handles: showHandles })
  }

  /** Keep handles a constant on-screen size. */
  function scaleHandles() {
    const camera = renderer.camera
    for (const handle of handles) {
      let scale: number
      if ((camera as Three.OrthographicCamera).isOrthographicCamera) {
        const ortho = camera as Three.OrthographicCamera
        scale = ((ortho.top - ortho.bottom) / Math.max(1, renderer.size.height)) * 12
      } else {
        const distance = camera.position.distanceTo(handle.position)
        scale =
          ((distance * Math.tan((renderer.perspective.fov * Math.PI) / 360) * 2) /
            Math.max(1, renderer.size.height)) *
          12
      }
      handle.scale.setScalar(Math.max(0.05, scale))
    }
  }

  /** Face handle within `radius` pixels of the pointer. */
  function handleAt(clientX: number, clientY: number, radius = 14): SelectionHandle | null {
    if (!selectionBox || !showHandles || !selection.visible) return null
    let best: SelectionHandle | null = null
    let bestDistance = radius
    for (const handle of handles) {
      const point = { x: handle.position.x, y: handle.position.y, z: handle.position.z }
      const screen = renderer.project(point)
      if (!screen) continue
      const distance = Math.hypot(screen.x - clientX, screen.y - clientY)
      if (distance < bestDistance) {
        bestDistance = distance
        best = { face: handle.userData.face as Face, point }
      }
    }
    return best
  }

  // --- Ghost preview ------------------------------------------------------
  const ghostMaterial = new three.MeshBasicMaterial({
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    vertexColors: true
  })
  const ghostGeometry = new three.BoxGeometry(1.002, 1.002, 1.002)
  const ghost = createInstancePool(ghostGeometry, ghostMaterial, {
    renderOrder: 5,
    max: MAX_GHOST_INSTANCES,
    parent: root
  })
  const ghostBounds = new three.LineSegments(unitEdges, lineMaterial(0x4ade80, 0.9))
  ghostBounds.visible = false
  root.add(ghostBounds)

  const scratchColor = new three.Color()

  /** Update the preview. `colors` is one color for every cell or one per cell. */
  function setGhost(
    cells: readonly Cell[],
    colors: number | ArrayLike<number>,
    bounds: Box | null = null,
    boundsColor = 0x4ade80
  ) {
    const count = Math.min(cells.length, MAX_GHOST_INSTANCES)
    const buffers = ghost.begin(count)
    if (buffers) {
      const { matrices, colors: target } = buffers
      let hex = -1
      for (let index = 0; index < count; index++) {
        const cell = cells[index]!
        const matrix = index * 16
        matrices[matrix + 12] = cell.x + 0.5
        matrices[matrix + 13] = cell.y + 0.5
        matrices[matrix + 14] = cell.z + 0.5
        const next = typeof colors === 'number' ? colors : colors[index]!
        if (next !== hex) scratchColor.setHex((hex = next))
        target[index * 3] = scratchColor.r
        target[index * 3 + 1] = scratchColor.g
        target[index * 3 + 2] = scratchColor.b
      }
    }
    ghost.commit(count)
    ghostBounds.visible = !!bounds
    if (bounds) {
      const size = boxSize(bounds)
      ghostBounds.position.set(
        bounds.min.x + size.x / 2,
        bounds.min.y + size.y / 2,
        bounds.min.z + size.z / 2
      )
      ghostBounds.scale.set(size.x + 0.04, size.y + 0.04, size.z + 0.04)
      ;(ghostBounds.material as Three.LineBasicMaterial).color.setHex(boundsColor)
    }
  }

  // --- Grid and bounds ----------------------------------------------------
  let grid: Three.Group | null = null
  function setGrid(
    box: { minX: number; maxX: number; minZ: number; maxZ: number; y: number } | null
  ) {
    if (grid) {
      grid.traverse(object => {
        const line = object as Three.LineSegments
        line.geometry?.dispose()
        ;(line.material as Three.Material | undefined)?.dispose?.()
      })
      grid.removeFromParent()
      grid = null
    }
    if (!box) return
    grid = new three.Group()
    const minor: number[] = []
    const major: number[] = []
    for (let x = box.minX; x <= box.maxX; x++) {
      const list = x % 8 === 0 ? major : minor
      list.push(x, box.y, box.minZ, x, box.y, box.maxZ)
    }
    for (let z = box.minZ; z <= box.maxZ; z++) {
      const list = z % 8 === 0 ? major : minor
      list.push(box.minX, box.y, z, box.maxX, box.y, z)
    }
    for (const [positions, color, opacity] of [
      [minor, 0x94a3b8, 0.22],
      [major, 0xcbd5e1, 0.4]
    ] as const) {
      const geometry = new three.BufferGeometry()
      geometry.setAttribute('position', new three.Float32BufferAttribute(positions, 3))
      grid.add(new three.LineSegments(geometry, lineMaterial(color, opacity)))
    }
    grid.position.y = 0.002
    root.add(grid)
  }

  const bounds = new three.LineSegments(unitEdges, lineMaterial(0x38bdf8, 0.55))
  bounds.visible = false
  root.add(bounds)
  function setBounds(box: Box | null) {
    bounds.visible = !!box
    if (!box) return
    const size = boxSize(box)
    bounds.position.set(box.min.x + size.x / 2, box.min.y + size.y / 2, box.min.z + size.z / 2)
    bounds.scale.set(size.x, size.y, size.z)
  }

  // --- Annotations --------------------------------------------------------
  const annotations = new three.Group()
  annotations.renderOrder = 8
  root.add(annotations)
  const annotationFill = new three.BoxGeometry(1, 1, 1)
  // Arrowheads point along +Y before they are turned to the arrow direction.
  const arrowHead = new three.ConeGeometry(0.22, 0.45, 12)
  const arrowUp = new three.Vector3(0, 1, 0)
  // Every annotation shares these four draw calls.
  const outlineMaterial = lineMaterial(0xffffff)
  const hiddenMaterial = lineMaterial(0xffffff, 0.3, false)
  outlineMaterial.vertexColors = true
  hiddenMaterial.vertexColors = true
  const fillMaterial = new three.MeshBasicMaterial({
    transparent: true,
    vertexColors: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1
  })
  // Arrowheads stay visible through blocks so buried connectors still read.
  const headMaterial = new three.MeshBasicMaterial({
    transparent: true,
    opacity: 0.9,
    vertexColors: true,
    depthTest: false,
    depthWrite: false
  })
  const outlines = createLinePool(outlineMaterial, { parent: annotations })
  const hiddenOutlines = createLinePool(hiddenMaterial, { renderOrder: 9, parent: annotations })
  // The fill opacity differs per annotation, so its colors carry alpha.
  const fills = createInstancePool(annotationFill, fillMaterial, {
    colorSize: 4,
    parent: annotations
  })
  const heads = createInstancePool(arrowHead, headMaterial, {
    renderOrder: 10,
    parent: annotations
  })
  const arrowDirection = new three.Vector3()
  const arrowTip = new three.Vector3()
  const arrowRotation = new three.Quaternion()
  const arrowScale = new three.Vector3(1, 1, 1)
  const arrowMatrix = new three.Matrix4()

  /** Write a box's edges from vertex `start`; returns the next free vertex. */
  function writeBoxEdges(
    target: { positions: Three.TypedArray; colors: Three.TypedArray },
    start: number,
    { min, max }: Box,
    color: Three.Color
  ): number {
    const { positions, colors } = target
    // Just outside the blocks, so the outline does not fight their faces.
    const margin = 0.015
    let offset = start * 3
    for (const corner of BOX_EDGES) {
      positions[offset] = corner & 1 ? max.x + 1 + margin : min.x - margin
      positions[offset + 1] = corner & 2 ? max.y + 1 + margin : min.y - margin
      positions[offset + 2] = corner & 4 ? max.z + 1 + margin : min.z - margin
      colors[offset] = color.r
      colors[offset + 1] = color.g
      colors[offset + 2] = color.b
      offset += 3
    }
    return start + BOX_EDGES.length
  }

  function setAnnotations(items: readonly StudioAnnotation[]) {
    const count = Math.min(items.length, MAX_ANNOTATIONS)
    let xrayCount = 0
    let fillCount = 0
    let arrowCount = 0
    for (let index = 0; index < count; index++) {
      const item = items[index]!
      if (item.xray) xrayCount++
      if (item.fill) fillCount++
      if (item.arrow) arrowCount++
    }
    const outline = outlines.begin(count * BOX_EDGES.length + arrowCount * 2)
    const hidden = hiddenOutlines.begin(xrayCount * BOX_EDGES.length)
    const fill = fills.begin(fillCount)
    const head = heads.begin(arrowCount)
    let outlineVertex = 0
    let hiddenVertex = 0
    let fillIndex = 0
    let headIndex = 0
    for (let index = 0; index < count; index++) {
      const { box, color: hex, fill: opacity, xray, arrow, arrowLength = 1.1 } = items[index]!
      const color = scratchColor.setHex(hex)
      outlineVertex = writeBoxEdges(outline, outlineVertex, box, color)
      if (xray) hiddenVertex = writeBoxEdges(hidden, hiddenVertex, box, color)
      const centerX = (box.min.x + box.max.x + 1) / 2
      const centerY = (box.min.y + box.max.y + 1) / 2
      const centerZ = (box.min.z + box.max.z + 1) / 2
      if (opacity) {
        const { matrices, colors } = fill!
        const matrix = fillIndex * 16
        matrices[matrix] = box.max.x - box.min.x + 1.02
        matrices[matrix + 5] = box.max.y - box.min.y + 1.02
        matrices[matrix + 10] = box.max.z - box.min.z + 1.02
        matrices[matrix + 12] = centerX
        matrices[matrix + 13] = centerY
        matrices[matrix + 14] = centerZ
        color.toArray(colors, fillIndex * 4)
        colors[fillIndex * 4 + 3] = opacity
        fillIndex++
      }
      if (arrow) {
        arrowTip.set(
          centerX + arrow.x * arrowLength,
          centerY + arrow.y * arrowLength,
          centerZ + arrow.z * arrowLength
        )
        const offset = outlineVertex * 3
        outline.positions[offset] = centerX
        outline.positions[offset + 1] = centerY
        outline.positions[offset + 2] = centerZ
        arrowTip.toArray(outline.positions, offset + 3)
        color.toArray(outline.colors, offset)
        color.toArray(outline.colors, offset + 3)
        outlineVertex += 2
        arrowRotation.setFromUnitVectors(
          arrowUp,
          arrowDirection.set(arrow.x, arrow.y, arrow.z).normalize()
        )
        arrowMatrix
          .compose(arrowTip, arrowRotation, arrowScale)
          .toArray(head!.matrices, headIndex * 16)
        color.toArray(head!.colors, headIndex * 3)
        headIndex++
      }
    }
    outlines.commit(outlineVertex)
    hiddenOutlines.commit(hiddenVertex)
    fills.commit(fillIndex)
    heads.commit(headIndex)
  }

  function beforeRender() {
    if (selection.visible && showHandles) scaleHandles()
  }

  function dispose() {
    ghost.dispose()
    setGrid(null)
    outlines.dispose()
    hiddenOutlines.dispose()
    fills.dispose()
    heads.dispose()
    annotationFill.dispose()
    arrowHead.dispose()
    for (const material of [outlineMaterial, hiddenMaterial, fillMaterial, headMaterial])
      material.dispose()
    unitEdges.dispose()
    ghostGeometry.dispose()
    handleGeometry.dispose()
  }

  return {
    setCursor,
    setSelection,
    setActiveHandle,
    handleAt,
    setGhost,
    setGrid,
    setBounds,
    setAnnotations,
    beforeRender,
    dispose
  }
}

export type Overlays = ReturnType<typeof createOverlays>

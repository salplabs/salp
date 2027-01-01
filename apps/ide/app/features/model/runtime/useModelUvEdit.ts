import type { Accessor, Setter } from '@solidjs/signals'
import { createMemo, createSignal } from '@solidjs/signals'
import {
  boxUvSpan,
  FACE_NAMES,
  cubeUvRects,
  fitUv,
  layoutUvTemplate,
  hideUv,
  isFaceUv,
  makeBoxUv,
  makePerFace,
  maximizeUv,
  mirrorUv,
  moveUv,
  pasteUv,
  projectBlockUv,
  resetUv,
  rotateUv,
  setFaceUv,
  setUvMaterial,
  showUv,
  snapUv,
  type EditableBone,
  type EditableCube,
  type EditableGeometry,
  type FaceName,
  type GeometryDocument,
  type UvMove,
  type UvTemplate,
  type UvTemplateOptions,
  type UvFaces,
  type Vec2
} from '@salplabs/editor-model'
import {
  faceUvRegion,
  faceUvSize,
  type FaceUvRect,
  type FaceUvRegion
} from '@salplabs/model-viewer/core'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import type { CSSProperties } from './runtime'

/** Default zoom in CSS pixels per geometry texel, sized for readable large UV maps. */
export const DEFAULT_UV_PX_PER_TEXEL = 4
export const UV_PX_PER_TEXEL_MIN = 1
export const UV_PX_PER_TEXEL_MAX = 32
/** Texel steps a UV drag snaps to; Shift drags in sixteenths. */
export const UV_SNAP_STEPS = [1, 0.5, 0.25] as const
const FREE_STEP = 1 / 16
/** How close, in screen pixels, the pointer must be to grab a corner. */
const HANDLE_PX = 6

/** A face drawn on the UV map. */
type UvFaceBox = {
  key: string
  bone: string
  cube: number
  face: FaceName
  region: FaceUvRegion
  style: CSSProperties
  /** One of the faces the UV edits change. */
  selected: boolean
  /** The face the fields and handles edit. */
  primary: boolean
  /** A face of a cube that is not selected, shown for reference. */
  dim: boolean
  /** Whether the cube uses box UV, so the face moves with its whole unwrap. */
  box: boolean
}

type SelectedCube = { bone: EditableBone; index: number; cube: EditableCube }

type UseModelUvEditOptions = {
  document: Accessor<GeometryDocument | null>
  activeGeometry: Accessor<EditableGeometry | null>
  selectedGeometryIndex: Accessor<number>
  currentBone: Accessor<EditableBone | null>
  currentCube: Accessor<EditableCube | null>
  currentElementLocked: Accessor<boolean>
  /** Every selected cube, primary first; the UV edits change all of them. */
  selectedCubes?: Accessor<SelectedCube[]>
  isElementLocked?: (bone: string, cube: number) => boolean
  selectedFace: Accessor<FaceName>
  setSelectedFace: Setter<FaceName>
  textureWidth: Accessor<number>
  textureHeight: Accessor<number>
  /** Owned by the panel so view-state persistence can read it pre-instantiation. */
  uvPxPerTexel: Accessor<number>
  setUvPxPerTexel: Setter<number>
  /** Resolves the scrollable UV viewport element for zoom/pant interactions. */
  getViewport: () => HTMLElement | null
  emitState: () => void
  mutate: (action: () => void, label?: string, patch?: () => GeometryChange | null) => void
  cubePatch: (kind?: 'cube-geometry' | 'cube-uv') => GeometryChange | null
  beginGesture: (label?: string) => void
  endGesture: (label?: string) => void
  publish: (deferred?: boolean) => void
}

/**
 * The UV map: which faces of the selected cubes it edits, what it draws, and
 * the edits its toolbar, fields and pointer make. Every edit goes through the
 * editor-model UV edits, so box and per-face cubes behave alike.
 */
export function useModelUvEdit(options: UseModelUvEditOptions) {
  const uvPxPerTexel = options.uvPxPerTexel
  const setUvPxPerTexel = options.setUvPxPerTexel
  /** Texel step a drag snaps to. */
  const [uvSnap, setUvSnap] = createSignal<number>(1)
  /** Whether faces of unselected cubes show, dimmed. */
  const [showAllUvs, setShowAllUvs] = createSignal(false)
  /** A face mapping copied for pasting onto others. */
  const [copiedUv, setCopiedUv] = createSignal<FaceUvRect | null>(null)
  /** Whether dragging faces carries their paint along. */
  const [moveTextureWithUv, setMoveTextureWithUv] = createSignal(false)
  /** Told the texels a drag moved, to move the paint with them. */
  let onFacesMoved: ((moves: UvMove[]) => void) | null = null
  /** The texels each dragged face covered when the drag began. */
  let dragRegions: { x: number; y: number; width: number; height: number }[] = []

  // ── Selection ─────────────────────────────────────────────────────────

  /**
   * Faces picked together with the primary face (`selectedFace`). Picking a
   * face anywhere else (the viewport, the face switch) starts over with it.
   */
  const [faceSet, setFaceSet] = createSignal<{ primary: FaceName; faces: FaceName[] }>({
    primary: options.selectedFace(),
    faces: [options.selectedFace()]
  })
  const selectedFaces = createMemo<FaceName[]>(() => {
    const set = faceSet()
    const primary = options.selectedFace()
    return set.primary === primary ? set.faces : [primary]
  })

  /** Pick a face; `add` toggles it in the selection instead. */
  function selectFace(face: FaceName, add = false) {
    let faces = add
      ? selectedFaces().includes(face)
        ? selectedFaces().filter(entry => entry !== face)
        : [...selectedFaces(), face]
      : [face]
    if (!faces.length) faces = [face]
    const primary = faces.includes(face) ? face : faces.at(-1)!
    setFaceSet({ primary, faces })
    options.setSelectedFace(primary)
    // Signals show the pick after the tick settles; a drag starting now uses this.
    return faces
  }

  const cubes = (): SelectedCube[] => {
    const listed = options.selectedCubes?.() ?? []
    if (listed.length) return listed
    const bone = options.currentBone()
    const cube = options.currentCube()
    return bone && cube ? [{ bone, index: bone.cubes.indexOf(cube), cube }] : []
  }
  /** The faces the edits change, cube by cube; locked cubes are left out. */
  const targets = (faces: FaceName[] = selectedFaces()): UvFaces[] => {
    if (options.currentElementLocked()) return []
    return cubes()
      .filter(entry => !options.isElementLocked?.(entry.bone.name, entry.index))
      .map(({ bone, cube }) => ({ bone, cube, faces }))
  }

  /** The selected face as drawn, in per-face terms, whatever the cube authored. */
  const selectedRect = createMemo(() => {
    const cube = options.currentCube()
    const bone = options.currentBone()
    return cube && bone ? (cubeUvRects(cube, bone)[options.selectedFace()] ?? null) : null
  })
  /** The cube the fields change, with its bone. */
  const owner = () => {
    const cube = options.currentCube()
    const bone = options.currentBone()
    return cube && bone && !options.currentElementLocked() ? { cube, bone } : null
  }
  const selected = () => {
    const target = owner()
    return target
      ? { ...target, faces: [options.selectedFace()], face: options.selectedFace() }
      : null
  }
  /** The selected face read now, not as last settled: commands may follow one another in a tick. */
  const rectNow = () => {
    const target = selected()
    return target ? (cubeUvRects(target.cube, target.bone)[target.face] ?? null) : null
  }

  const currentUvOrigin = createMemo<[number, number]>(() => {
    const cube = options.currentCube()
    if (!cube) return [0, 0] as [number, number]
    if (!isFaceUv(cube.uv)) return cube.uv
    return selectedRect()?.uv ?? [0, 0]
  })
  const currentUvSize = createMemo<[number, number]>(() => {
    const cube = options.currentCube()
    if (!cube) return [1, 1] as [number, number]
    // Box UV: outline the full unwrap (2w+2d × d+h), not a single face.
    if (!isFaceUv(cube.uv)) return boxUvSpan(cube.size)
    return selectedRect()?.size ?? faceUvSize(cube.size, options.selectedFace())
  })
  const currentFaceUv = createMemo(() => {
    const cube = options.currentCube()
    return cube && isFaceUv(cube.uv) ? (cube.uv[options.selectedFace()] ?? null) : null
  })

  // ── Drawing ───────────────────────────────────────────────────────────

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

  /** Where a texel region sits on the map; a flipped face still covers its texels. */
  function regionStyle(region: { x: number; y: number; width: number; height: number }) {
    return {
      left: `${(region.x / options.textureWidth()) * 100}%`,
      top: `${(region.y / options.textureHeight()) * 100}%`,
      width: `${(region.width / options.textureWidth()) * 100}%`,
      height: `${(region.height / options.textureHeight()) * 100}%`
    }
  }

  /**
   * Every face the map draws: each face of the selected cubes, and with "All
   * UVs" the faces of the rest of the model, dimmed. Selected faces come last
   * so they draw on top, the primary face last of all.
   */
  const uvFaceBoxes = createMemo<UvFaceBox[]>(
    () => {
      const geometry = options.activeGeometry()
      if (!geometry) return []
      const picked = cubes()
      const pickedKeys = new Set(picked.map(entry => `${entry.bone.name}\u0000${entry.index}`))
      const primaryCube = options.currentCube()
      const faces = selectedFaces()
      const primaryFace = options.selectedFace()
      const boxes: UvFaceBox[] = []
      const add = (bone: EditableBone, index: number, cube: EditableCube, dim: boolean) => {
        for (const [face, rect] of Object.entries(cubeUvRects(cube, bone)) as [
          FaceName,
          FaceUvRect
        ][]) {
          const region = faceUvRegion(rect, face)
          const isPicked = !dim && faces.includes(face)
          boxes.push({
            key: `${bone.name}\u0000${index}\u0000${face}`,
            bone: bone.name,
            cube: index,
            face,
            region,
            style: regionStyle(region),
            selected: isPicked,
            primary: isPicked && cube === primaryCube && face === primaryFace,
            dim,
            box: !isFaceUv(cube.uv)
          })
        }
      }
      if (showAllUvs())
        for (const bone of geometry.bones)
          bone.cubes.forEach((cube, index) => {
            if (!pickedKeys.has(`${bone.name}\u0000${index}`)) add(bone, index, cube, true)
          })
      for (const entry of picked) add(entry.bone, entry.index, entry.cube, false)
      const rank = (box: UvFaceBox) => (box.dim ? 0 : box.primary ? 3 : box.selected ? 2 : 1)
      return boxes.sort((a, b) => rank(a) - rank(b))
    },
    { equals: false }
  )

  // ── Zoom and pan ──────────────────────────────────────────────────────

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

  /** Scroll the UV map so the selected cube (or face) rect is centered in the viewport. */
  function scrollUvSelectionIntoView(viewport: HTMLElement | null = options.getViewport()) {
    if (!viewport || !options.currentCube()) return
    const [originU, originV] = currentUvOrigin()
    const [sizeU, sizeV] = currentUvSize()
    const scale = uvPxPerTexel()
    const left = Math.min(originU, originU + sizeU) * scale
    const top = Math.min(originV, originV + sizeV) * scale
    const width = Math.max(Math.abs(sizeU) * scale, scale)
    const height = Math.max(Math.abs(sizeV) * scale, scale)
    const maxLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth)
    const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    const scrollLeft = Math.max(0, Math.min(left + width / 2 - viewport.clientWidth / 2, maxLeft))
    const scrollTop = Math.max(0, Math.min(top + height / 2 - viewport.clientHeight / 2, maxTop))
    viewport.scrollTo({ left: scrollLeft, top: scrollTop, behavior: 'smooth' })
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

  let uvPanPointerId: number | null = null
  let uvPanLast: { x: number; y: number } | null = null

  function onUvViewportPointerDown(event: PointerEvent) {
    // Middle mouse, or Alt+left, pans the zoomed UV map.
    if (event.button === 1 || (event.button === 0 && event.altKey)) {
      const viewport = options.getViewport()
      if (!viewport) return
      event.preventDefault()
      uvPanPointerId = event.pointerId
      uvPanLast = { x: event.clientX, y: event.clientY }
      viewport.setPointerCapture(event.pointerId)
    }
  }

  function onUvViewportPointerMove(event: PointerEvent) {
    if (uvPanPointerId !== event.pointerId || !uvPanLast) return
    const viewport = options.getViewport()
    if (!viewport) return
    viewport.scrollLeft -= event.clientX - uvPanLast.x
    viewport.scrollTop -= event.clientY - uvPanLast.y
    uvPanLast = { x: event.clientX, y: event.clientY }
  }

  function onUvViewportPointerUp(event: PointerEvent) {
    if (uvPanPointerId !== event.pointerId) return
    const viewport = options.getViewport()
    if (viewport?.hasPointerCapture(event.pointerId))
      viewport.releasePointerCapture(event.pointerId)
    uvPanPointerId = null
    uvPanLast = null
  }

  // ── Edits ─────────────────────────────────────────────────────────────

  /** Run an edit over every target as one undo step. */
  function editTargets(
    label: string,
    edit: (target: UvFaces) => void,
    faces: FaceName[] = selectedFaces()
  ) {
    const list = targets(faces)
    if (!list.length) return false
    options.mutate(
      () => {
        for (const target of list) edit(target)
      },
      list.length > 1 ? `${label} (${list.length} cubes)` : label,
      list.length === 1 ? () => options.cubePatch('cube-uv') : () => ({ kind: 'topology' })
    )
    return true
  }
  const document = () => options.document() ?? undefined
  const textureSize = (): Vec2 => [options.textureWidth(), options.textureHeight()]

  const fitFaces = () => editTargets('Fit UV', fitUv)
  const maximizeFaces = () =>
    editTargets('Maximize UV', target => maximizeUv(target, textureSize()))
  const mirrorFaces = (axis: 0 | 1) => editTargets('Mirror UV', target => mirrorUv(target, axis))
  const rotateFaces = (turns: number) =>
    editTargets('Rotate UV', target => rotateUv(target, turns, document()))
  const resetFaces = () => editTargets('Reset UV', resetUv)
  const snapFaces = () => editTargets('Snap UV', target => snapUv(target, uvSnap()))
  const hideFaces = () => editTargets('Hide faces', hideUv)
  /** Cut every face of the selected cubes from a 16×16 block texture where it sits in the block. */
  const projectBlockFaces = () => editTargets('Map as a block', projectBlockUv, [...FACE_NAMES])
  const showFaces = () => editTargets('Show faces', showUv)
  const copyFace = () => {
    const rect = rectNow()
    if (rect) setCopiedUv({ ...rect, uv: [...rect.uv], size: [...rect.size] })
  }
  const pasteFaces = () => {
    const copied = copiedUv()
    if (copied) editTargets('Paste UV', target => pasteUv(target, copied, document()))
  }

  /** Box UV or per-face mappings for the selected cubes, drawing the same texels where they can. */
  function setUvMode(mode: 'box' | 'face') {
    editTargets(mode === 'face' ? 'Use per-face UV' : 'Use box UV', ({ cube, bone }) => {
      if (mode === 'face') makePerFace(cube, bone)
      else makeBoxUv(cube, bone)
    })
  }

  /** Name the selected faces' material instance, or clear it with an empty value. */
  function updateFaceMaterial(value: string) {
    if (!rectNow()) return
    editTargets('Edit face material', target => setUvMaterial(target, value))
  }

  function updateUv(axis: number, value: string, size = false) {
    const target = selected()
    if (!target) return
    if (size && !isFaceUv(target.cube.uv)) return
    const number = Number(value) || 0
    options.mutate(
      () => {
        if (!isFaceUv(target.cube.uv)) {
          const delta: [number, number] = [0, 0]
          delta[axis] = number - target.cube.uv[axis]!
          return moveUv(target, delta)
        }
        const rect = cubeUvRects(target.cube, target.bone)[target.face]
        const next: [number, number] = [
          ...(size
            ? (rect?.size ?? faceUvSize(target.cube.size, target.face))
            : (rect?.uv ?? [0, 0]))
        ]
        next[axis] = number
        if (!rect) showUv(target)
        setFaceUv(target, size ? { size: next } : { uv: next })
      },
      'Edit UV',
      () => options.cubePatch('cube-uv')
    )
  }

  // ── Pointer ───────────────────────────────────────────────────────────

  // Drag state is intentionally plain identity — reactive updates at pointer-move
  // frequency would re-render the whole panel per pixel.
  let uvPointerId: number | null = null
  let uvDragMode: 'move' | 'resize' = 'move'
  /** The faces a drag moves, fixed when it starts. */
  let dragFaces: FaceName[] = []
  /** Texel the drag started at, and how far the faces have moved since. */
  let dragStart: Vec2 = [0, 0]
  let dragApplied: Vec2 = [0, 0]
  /** For a resize: which authored edge each axis moves (`start` = `uv`, `end` = `uv + uv_size`). */
  let resizeEdges: ['start' | 'end', 'start' | 'end'] = ['end', 'end']

  /** The texel under the pointer, unrounded. */
  function texelAt(event: PointerEvent): Vec2 {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    return [
      ((event.clientX - rect.left) / rect.width) * options.textureWidth(),
      ((event.clientY - rect.top) / rect.height) * options.textureHeight()
    ]
  }
  const snapped = (value: number, event: PointerEvent) => {
    const step = event.shiftKey ? FREE_STEP : uvSnap()
    return Math.round(value / step) * step
  }

  /** The selected face box under a texel, the primary face first. */
  function boxAt(point: Vec2): UvFaceBox | null {
    const boxes = uvFaceBoxes()
    for (let index = boxes.length - 1; index >= 0; index--) {
      const box = boxes[index]!
      if (box.dim) continue
      const { x, y, width, height } = box.region
      if (point[0] >= x && point[0] <= x + width && point[1] >= y && point[1] <= y + height)
        return box
    }
    return null
  }

  /** The primary face's corner under a texel, as the authored edge each axis moves. */
  function cornerAt(point: Vec2, event: PointerEvent): ['start' | 'end', 'start' | 'end'] | null {
    const cube = options.currentCube()
    const rect = selectedRect()
    if (!cube || !rect || !isFaceUv(cube.uv)) return null
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const reach: Vec2 = [
      Math.max(0.5, (HANDLE_PX * options.textureWidth()) / bounds.width),
      Math.max(0.5, (HANDLE_PX * options.textureHeight()) / bounds.height)
    ]
    const edges = [0, 1].map(axis => {
      const start = rect.uv[axis]!
      const end = start + rect.size[axis]!
      const toStart = Math.abs(point[axis]! - start)
      const toEnd = Math.abs(point[axis]! - end)
      if (Math.min(toStart, toEnd) > reach[axis]!) return null
      // The end wins a tie: a fresh face grows from its far corner.
      return toEnd <= toStart ? 'end' : 'start'
    })
    return edges[0] && edges[1] ? [edges[0], edges[1]] : null
  }

  function updateUvFromPointer(event: PointerEvent) {
    const point = texelAt(event)
    const label = uvDragMode === 'resize' ? 'Resize UV' : 'Move UV'
    if (uvDragMode === 'resize') {
      const target = selected()
      if (!target) return
      // A save/undo can accept the current segment while the pointer is held.
      // The next move starts another segment against the new clean/history state.
      options.beginGesture(label)
      options.mutate(
        () => {
          const rect = cubeUvRects(target.cube, target.bone)[target.face]
          if (!rect) return
          const uv: Vec2 = [...rect.uv]
          const size: Vec2 = [...rect.size]
          for (const axis of [0, 1] as const) {
            const at = snapped(point[axis], event)
            if (resizeEdges[axis] === 'start') {
              const end = uv[axis] + size[axis]
              // Dragging past the far edge flips the face; it never collapses to nothing.
              if (at !== end) {
                uv[axis] = at
                size[axis] = end - at
              }
            } else if (at !== uv[axis]) size[axis] = at - uv[axis]
          }
          setFaceUv(target, { uv, size })
        },
        label,
        () => options.cubePatch('cube-uv')
      )
    } else {
      const delta: Vec2 = [
        snapped(point[0] - dragStart[0], event),
        snapped(point[1] - dragStart[1], event)
      ]
      const step: Vec2 = [delta[0] - dragApplied[0], delta[1] - dragApplied[1]]
      if (!step[0] && !step[1]) return
      options.beginGesture(label)
      if (editTargets(label, target => moveUv(target, step), dragFaces)) dragApplied = delta
    }
    options.publish(true)
  }

  function onUvPointerDown(event: PointerEvent) {
    if (!options.currentCube() || options.currentElementLocked()) return
    // Viewport owns middle-drag / Alt-drag pan.
    if (event.button === 1 || event.altKey) return
    if (event.button !== 0) return
    const point = texelAt(event)
    const corner = cornerAt(point, event)
    const hit = corner ? null : boxAt(point)
    if (hit && event.shiftKey) {
      selectFace(hit.face, true)
      return
    }
    dragFaces = hit && !selectedFaces().includes(hit.face) ? selectFace(hit.face) : selectedFaces()
    uvPointerId = event.pointerId
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    dragApplied = [0, 0]
    if (corner) {
      uvDragMode = 'resize'
      resizeEdges = corner
      // A click alone must not snap fractional UV coordinates.
      return
    } else {
      uvDragMode = 'move'
      dragRegions = targets(dragFaces).flatMap(({ cube, bone, faces }) => {
        if (!isFaceUv(cube.uv)) {
          const [width, height] = boxUvSpan(cube.size)
          return [{ x: cube.uv[0], y: cube.uv[1], width, height }]
        }
        const rects = cubeUvRects(cube, bone)
        return faces.flatMap(face => (rects[face] ? [faceUvRegion(rects[face]!, face)] : []))
      })
      // Away from every face, the faces jump so the primary one starts there.
      const primary = selectedRect()
      dragStart =
        hit || !primary
          ? point
          : (() => {
              const region = faceUvRegion(primary, options.selectedFace())
              const cube = options.currentCube()!
              // A box-UV cube moves by its unwrap's origin.
              return isFaceUv(cube.uv) ? [region.x, region.y] : [...cube.uv]
            })()
    }
    updateUvFromPointer(event)
  }

  function onUvPointerMove(event: PointerEvent) {
    if (uvPointerId !== event.pointerId) return
    updateUvFromPointer(event)
  }

  function onUvPointerUp(event: PointerEvent) {
    if (uvPointerId !== event.pointerId) return
    uvPointerId = null
    const target = event.currentTarget as HTMLElement
    if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId)
    options.endGesture(uvDragMode === 'resize' ? 'Resize UV' : 'Move UV')
    options.emitState()
    const [dx, dy] = dragApplied
    if (uvDragMode === 'move' && (dx || dy) && moveTextureWithUv() && onFacesMoved)
      onFacesMoved(
        dragRegions.map(region => ({
          from: { x: region.x, y: region.y, width: region.width, height: region.height },
          to: [region.x + dx, region.y + dy]
        }))
      )
  }

  /** Who moves the paint when faces are dragged with Move paint on. */
  function setFacesMovedListener(listener: ((moves: UvMove[]) => void) | null) {
    onFacesMoved = listener
  }

  /**
   * Lay out the whole geometry's UVs without overlaps and size its texture to
   * fit. Returns the layout, whose moves carry the old paint along, or null.
   */
  function generateUvTemplate(templateOptions: UvTemplateOptions = {}): UvTemplate | null {
    const geometry = options.activeGeometry()
    if (!geometry || !options.document() || options.currentElementLocked()) return null
    const result = layoutUvTemplate(geometry, { padding: 1, ...templateOptions })
    if (!result) return null
    options.mutate(() => {
      options.document()!.geometries[options.selectedGeometryIndex()] = result.geometry
    }, 'Generate UV template')
    return result
  }

  return {
    uvPxPerTexel,
    uvSnap,
    setUvSnap,
    showAllUvs,
    setShowAllUvs,
    copiedUv,
    moveTextureWithUv,
    setMoveTextureWithUv,
    setFacesMovedListener,
    selectedFaces,
    selectFace,
    uvFaceBoxes,
    currentUvOrigin,
    currentUvSize,
    currentFaceUv,
    selectedRect,
    uvWorkspaceStyle,
    uvGridStyle,
    zoomUv,
    resetUvZoom,
    fitUvZoom,
    scrollUvSelectionIntoView,
    onUvWheel,
    onUvViewportPointerDown,
    onUvViewportPointerMove,
    onUvViewportPointerUp,
    setUvMode,
    fitFaces,
    maximizeFaces,
    mirrorFaces,
    rotateFaces,
    resetFaces,
    snapFaces,
    hideFaces,
    showFaces,
    projectBlockFaces,
    copyFace,
    pasteFaces,
    updateFaceMaterial,
    updateUv,
    onUvPointerDown,
    onUvPointerMove,
    onUvPointerUp,
    generateUvTemplate
  }
}

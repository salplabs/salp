import { createFaceSelection } from './runtime/useModelSelectionState'
import { whenSettled } from '~/shared/settled'
import { describe, expect, it, vi } from 'vitest'
import { createMemo as createDerived, createSignal as createCell } from '@solidjs/signals'
import { useModelUvEdit } from './runtime/useModelUvEdit'
import {
  setGeometryField,
  isFaceUv,
  parseGeometryDocument,
  serializeGeometryDocument,
  type EditableCube,
  type EditableGeometry
} from '@salplabs/editor-model'

function makeCube(overrides: Partial<EditableCube> = {}): EditableCube {
  return {
    origin: [0, 0, 0],
    size: [4, 4, 4],
    uv: [0, 0],
    ...overrides
  }
}

function createHarness(cube: EditableCube = makeCube(), others: EditableCube[] = []) {
  const geometry: EditableGeometry = {
    description: { identifier: 'test:geo' },
    bones: [{ name: 'body', cubes: [cube, ...others] }]
  }
  const [document, setDocument] = createCell<
    import('@salplabs/editor-model').GeometryDocument | null
  >(
    {
      formatVersion: '1.12.0',
      geometries: [geometry],
      extras: {},
      legacy: false
    },
    { equals: false }
  )
  const activeGeometry = createDerived(() => document()?.geometries[0] ?? null, {
    equals: false
  })
  const currentBone = createDerived(() => activeGeometry()?.bones[0] ?? null, { equals: false })
  const currentCube = createDerived(() => activeGeometry()?.bones[0]?.cubes[0] ?? null, {
    equals: false
  })
  const faces = createFaceSelection('north')
  const textureWidth = createDerived(() => 16)
  const textureHeight = createDerived(() => 16)
  const [uvPxPerTexel, setUvPxPerTexel] = createCell(4)
  const viewportEl: Record<string, unknown> = {
    scrollWidth: 400,
    clientWidth: 100,
    scrollHeight: 200,
    clientHeight: 100,
    scrollTo: vi.fn(),
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 100 }),
    setPointerCapture: vi.fn(),
    hasPointerCapture: () => true,
    releasePointerCapture: vi.fn()
  }
  let scrollLeft = 40
  let scrollTop = 30
  Object.defineProperty(viewportEl, 'scrollLeft', {
    get: () => scrollLeft,
    set: v => {
      scrollLeft = v
    }
  })
  Object.defineProperty(viewportEl, 'scrollTop', {
    get: () => scrollTop,
    set: v => {
      scrollTop = v
    }
  })
  const historyLabels: string[] = []

  const edits = useModelUvEdit({
    document,
    activeGeometry,
    selectedGeometryIndex: createCell<number>(0)[0],
    currentBone,
    currentCube,
    currentElementLocked: () => false,
    selectedCubes: () => {
      const bone = currentBone()
      return bone ? bone.cubes.map((entry, index) => ({ bone, index, cube: entry })) : []
    },
    ...faces,
    isElementLocked: () => false,
    textureWidth,
    textureHeight,
    uvPxPerTexel,
    setUvPxPerTexel,
    getViewport: () => viewportEl as unknown as HTMLElement,
    emitState: vi.fn(),
    mutate: (action, _label, patch) => {
      action()
      setDocument(value => value)
      patch?.()
    },
    beginGesture: vi.fn(),
    endGesture: label => {
      if (label) historyLabels.push(label)
    },
    cubePatch: kind => ({ kind }) as never,
    publish: () => {}
  })

  return {
    edits,
    publishGeometry: () => setDocument(value => value),
    document,
    setDocument,
    cube,
    currentBone,
    currentCube,
    selectedFace: faces.selectedFace,
    setSelectedFace: faces.selectFace,
    uvPxPerTexel,
    viewportEl,
    historyLabels
  }
}

describe('useModelUvEdit', () => {
  it('leaves geometry and paint alone when a template cannot move every UV', () => {
    const h = createHarness(makeCube({ uv: [24, 24], rawFields: { uv: [24, 24, 7] } }))
    const before = h.document()!.geometries[0]
    expect(h.edits.generateUvTemplate()).toBeNull()
    expect(h.document()!.geometries[0]).toBe(before)
  })

  it.each([
    { label: 'cube mirror', cubeMirror: true, boneMirror: false, mirrored: true },
    { label: 'inherited bone mirror', cubeMirror: undefined, boneMirror: true, mirrored: true },
    { label: 'cube disables bone mirror', cubeMirror: false, boneMirror: true, mirrored: false },
    { label: 'cube and bone mirror', cubeMirror: true, boneMirror: true, mirrored: true },
    { label: 'no mirror', cubeMirror: undefined, boneMirror: undefined, mirrored: false }
  ])('previews all box faces with $label', async ({ cubeMirror, boneMirror, mirrored }) => {
    const h = createHarness(makeCube({ size: [2, 3, 1], uv: [1, 2], mirror: cubeMirror }))
    setGeometryField(h.currentBone()!, 'mirror', boneMirror)
    h.publishGeometry()
    const expected = {
      east: { left: mirrored ? '25%' : '6.25%', top: '18.75%', width: '6.25%', height: '18.75%' },
      west: { left: mirrored ? '6.25%' : '25%', top: '18.75%', width: '6.25%', height: '18.75%' },
      north: { left: '12.5%', top: '18.75%', width: '12.5%', height: '18.75%' },
      south: { left: '31.25%', top: '18.75%', width: '12.5%', height: '18.75%' },
      up: { left: '12.5%', top: '12.5%', width: '12.5%', height: '6.25%' },
      down: { left: '25%', top: '12.5%', width: '12.5%', height: '6.25%' }
    }
    for (const face of Object.keys(expected) as Array<keyof typeof expected>) {
      h.setSelectedFace(face)
      await whenSettled()
      expect(h.edits.uvFaceBoxes().find(box => box.primary)?.style, face).toEqual(expected[face])
    }
  })

  it('reacts to cube and bone mirror toggles without changing the UV origin', async () => {
    const h = createHarness(makeCube({ size: [2, 3, 1], uv: [1, 2] }))
    h.setSelectedFace('east')
    await whenSettled()
    expect(h.edits.uvFaceBoxes().find(box => box.primary)?.style?.left).toBe('6.25%')
    setGeometryField(h.currentBone()!, 'mirror', true)
    h.publishGeometry()
    await whenSettled()
    expect(h.edits.uvFaceBoxes().find(box => box.primary)?.style?.left).toBe('25%')
    setGeometryField(h.currentCube()!, 'mirror', false)
    h.publishGeometry()
    await whenSettled()
    expect(h.edits.uvFaceBoxes().find(box => box.primary)?.style?.left).toBe('6.25%')
    setGeometryField(h.currentCube()!, 'mirror', true)
    h.publishGeometry()
    await whenSettled()
    expect(h.edits.uvFaceBoxes().find(box => box.primary)?.style?.left).toBe('25%')
    setGeometryField(h.currentBone()!, 'mirror', false)
    h.publishGeometry()
    await whenSettled()
    expect(h.edits.uvFaceBoxes().find(box => box.primary)?.style?.left).toBe('25%')
    setGeometryField(h.currentCube()!, 'mirror', undefined)
    h.publishGeometry()
    await whenSettled()
    expect(h.edits.uvFaceBoxes().find(box => box.primary)?.style?.left).toBe('6.25%')
    expect(h.cube.uv).toEqual([1, 2])
  })

  it('updates box UV origins and skips size edits for box UV cubes', () => {
    const h = createHarness()

    h.edits.updateUv(0, '8')
    expect(h.cube.uv).toEqual([8, 0])

    // Box UV has no per-face sizes; the guard must reject the edit.
    h.edits.updateUv(1, '6', true)
    expect(h.cube.uv).toEqual([8, 0])
  })

  it('creates a default face mapping on demand and removes it when emptying', async () => {
    const h = createHarness(makeCube({ uv: {} }))

    h.edits.showFaces()
    expect(isFaceUv(h.cube.uv)).toBe(true)
    if (isFaceUv(h.cube.uv)) {
      expect(h.cube.uv.north).toEqual({ uv: [0, 0], uv_size: [4, 4] })
    }

    h.setSelectedFace('south')
    await whenSettled()
    h.edits.showFaces()
    if (isFaceUv(h.cube.uv)) {
      expect(Object.keys(h.cube.uv)).toEqual(['north', 'south'])
    }

    h.setSelectedFace('north')
    await whenSettled()
    h.edits.hideFaces()
    h.setSelectedFace('south')
    await whenSettled()
    h.edits.hideFaces()
    // Without faces the cube stays per-face and draws nothing.
    expect(h.cube.uv).toEqual({})
  })

  it('switches a cube between box UV and per-face without moving a texel', async () => {
    const h = createHarness(makeCube({ size: [2, 3, 1], uv: [1, 2] }))
    h.setSelectedFace('east')
    await whenSettled()
    const before = h.edits.uvFaceBoxes().find(box => box.primary)?.style
    h.edits.setUvMode('face')
    await whenSettled()
    expect(Object.keys(h.cube.uv)).toHaveLength(6)
    expect(h.edits.uvFaceBoxes().find(box => box.primary)?.style).toEqual(before)
    h.edits.setUvMode('box')
    expect(h.cube.uv).toEqual([1, 2])
  })

  it('rotates faces and stores material instances only for non-empty values', () => {
    const h = createHarness(makeCube({ uv: {} }))
    h.edits.showFaces()

    h.edits.rotateFaces(1)
    if (isFaceUv(h.cube.uv)) {
      expect(h.cube.uv.north?.uv_rotation).toBe(90)
    }

    h.edits.updateFaceMaterial('minecraft:emissive')
    if (isFaceUv(h.cube.uv)) {
      expect(h.cube.uv.north?.material_instance).toBe('minecraft:emissive')
    }

    h.edits.updateFaceMaterial('  ')
    if (isFaceUv(h.cube.uv)) {
      expect(h.cube.uv.north?.material_instance).toBeUndefined()
    }
  })

  it('clamps zoom to the configured bounds and resets to the default', async () => {
    const h = createHarness()

    h.edits.zoomUv(999)
    await whenSettled()
    expect(h.uvPxPerTexel()).toBe(32)

    h.edits.zoomUv(-999)
    await whenSettled()
    expect(h.uvPxPerTexel()).toBe(1)

    h.edits.resetUvZoom()
    await whenSettled()
    expect(h.uvPxPerTexel()).toBe(4)
  })

  it('scrolls the selected UV rect into view with margins clamped to the viewport', () => {
    const { edits, viewportEl } = createHarness(makeCube())

    edits.scrollUvSelectionIntoView()

    expect(viewportEl.scrollTo).toHaveBeenCalledTimes(1)
    const options = (viewportEl.scrollTo as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      left: number
      top: number
    }
    expect(options.left).toBe(0)
    expect(options.top).toBe(0)
  })

  it('keeps wheel zoom anchored to the texel under the cursor', async () => {
    const { edits, uvPxPerTexel, viewportEl } = createHarness()

    const event = {
      metaKey: true,
      ctrlKey: false,
      deltaY: -100,
      clientX: 60,
      clientY: 40,
      preventDefault: vi.fn()
    } as unknown as WheelEvent

    edits.onUvWheel(event)
    await whenSettled()

    expect(uvPxPerTexel()).toBe(5)
    expect(event.preventDefault).toHaveBeenCalled()
    // Anchor x = 60-10+40 = 90 → newScroll = 90 * (5/4) - 50 = 62.5.
    expect(viewportEl.scrollLeft).toBeCloseTo(62.5)
    // Anchor y = 40-20+30 = 50 → newScroll = 50 * (5/4) - 20 = 42.5.
    expect(viewportEl.scrollTop).toBeCloseTo(42.5)
  })

  it('zooms by one step for several small moves of a pinch', async () => {
    const { edits, uvPxPerTexel } = createHarness()
    const pinch = async (deltaY: number) => {
      edits.onUvWheel({ ctrlKey: true, deltaY, preventDefault: vi.fn() } as unknown as WheelEvent)
      await whenSettled()
      return uvPxPerTexel()
    }

    expect(await pinch(-8)).toBe(4)
    expect(await pinch(-8)).toBe(4)
    expect(await pinch(-8)).toBe(5)
    // Turning around starts again.
    expect(await pinch(-8)).toBe(5)
    expect(await pinch(12)).toBe(5)
    expect(await pinch(12)).toBe(4)
  })

  it('ignores plain wheel scrolling without modifier keys', () => {
    const { edits, uvPxPerTexel } = createHarness()

    const event = {
      metaKey: false,
      ctrlKey: false,
      deltaY: -10,
      preventDefault: vi.fn()
    } as unknown as WheelEvent

    edits.onUvWheel(event)

    expect(uvPxPerTexel()).toBe(4)
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('records a resize gesture only once on pointer release', async () => {
    const h = createHarness(makeCube({ uv: {} }))
    h.edits.showFaces()
    await whenSettled()
    if (!isFaceUv(h.cube.uv)) throw new Error('expected face UV')

    const target = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 16, height: 16 }),
      setPointerCapture: vi.fn(),
      hasPointerCapture: () => false
    }
    const downEvent = {
      button: 0,
      pointerId: 7,
      altKey: false,
      // Inside the default 4x4 face rect and within the resize-handle
      // tolerance of its lower-right corner → resize mode.
      clientX: 3,
      clientY: 3,
      currentTarget: target
    } as unknown as PointerEvent

    h.edits.onUvPointerDown(downEvent)
    expect(target.setPointerCapture).toHaveBeenCalledWith(7)
    h.edits.onUvPointerUp(downEvent)
    h.edits.onUvPointerUp(downEvent)
    expect(h.historyLabels).toEqual(['Resize UV'])
  })

  it('pans the viewport with middle or alt-left drags only', () => {
    const { edits, viewportEl } = createHarness()

    const down = (button: number, altKey: boolean) => {
      const event = {
        button,
        altKey,
        pointerId: 3,
        clientX: 20,
        clientY: 25,
        preventDefault: vi.fn()
      } as unknown as PointerEvent
      edits.onUvViewportPointerDown(event)
      return event
    }

    // Left click without Alt does not pan.
    down(0, false)
    expect(viewportEl.setPointerCapture).not.toHaveBeenCalled()
    const initialScrollLeft = viewportEl.scrollLeft as number

    const panStart = down(0, true)
    expect(viewportEl.setPointerCapture).toHaveBeenCalledWith(3)

    edits.onUvViewportPointerMove({
      pointerId: panStart.pointerId,
      clientX: 35,
      clientY: 45
    } as PointerEvent)
    expect(viewportEl.scrollLeft).toBe(initialScrollLeft - 15)
    expect(viewportEl.scrollTop).toBe(10)

    edits.onUvViewportPointerUp({ pointerId: panStart.pointerId } as PointerEvent)
    expect(viewportEl.releasePointerCapture).toHaveBeenCalledWith(panStart.pointerId)

    // A move after pointer-up must not keep panning.
    edits.onUvViewportPointerMove({
      pointerId: panStart.pointerId,
      clientX: 100,
      clientY: 100
    } as PointerEvent)
    expect(viewportEl.scrollLeft).toBe(initialScrollLeft - 15)
  })

  it('selects several faces and edits them on every selected cube', async () => {
    const h = createHarness(makeCube({ size: [2, 2, 2], uv: {} }), [
      makeCube({ size: [2, 2, 2], uv: [8, 8] })
    ])
    h.edits.showFaces()
    h.edits.selectFace('south', true)
    await whenSettled()
    expect(h.edits.selectedFaces()).toEqual(['north', 'south'])
    h.edits.showFaces()
    h.edits.mirrorFaces(0)
    const [first, second] = h.currentBone()!.cubes
    if (!isFaceUv(first!.uv) || !isFaceUv(second!.uv)) throw new Error('expected per-face UV')
    expect(first!.uv.north).toEqual({ uv: [2, 0], uv_size: [-2, 2] })
    expect(first!.uv.south).toEqual({ uv: [2, 0], uv_size: [-2, 2] })
    // The box-UV cube turned per-face to flip its faces; the rest keep their texels.
    expect(second!.uv.north).toEqual({ uv: [12, 10], uv_size: [-2, 2] })
    expect(second!.uv.east).toEqual({ uv: [8, 10], uv_size: [2, 2] })
    expect(h.historyLabels).toEqual([])
    // Picking a face elsewhere starts the selection over.
    h.setSelectedFace('up')
    await whenSettled()
    expect(h.edits.selectedFaces()).toEqual(['up'])
    h.setSelectedFace('south')
    await whenSettled()
    expect(h.edits.selectedFaces()).toEqual(['south'])
  })

  it('draws the faces of the selected cubes, the primary face on top', async () => {
    const h = createHarness(makeCube({ size: [2, 3, 1], uv: [1, 2] }))
    h.setSelectedFace('east')
    await whenSettled()
    const boxes = h.edits.uvFaceBoxes()
    expect(boxes).toHaveLength(6)
    expect(boxes.at(-1)).toMatchObject({ face: 'east', primary: true, box: true })
    expect(boxes.at(-1)!.style).toEqual({
      left: '6.25%',
      top: '18.75%',
      width: '6.25%',
      height: '18.75%'
    })
  })

  it('keeps all selected cubes undimmed with All UVs', async () => {
    const h = createHarness(makeCube({ size: [1, 1, 1], uv: [0, 0] }))
    h.currentBone()!.cubes.push(makeCube({ size: [1, 1, 1], uv: [4, 4] }))
    h.publishGeometry()
    h.edits.setShowAllUvs(true)
    await whenSettled()
    expect(h.edits.uvFaceBoxes()).toHaveLength(12)
    expect(h.edits.uvFaceBoxes().every(box => !box.dim)).toBe(true)
  })

  it('flips a face by dragging its corner past the far edge', async () => {
    const h = createHarness(makeCube({ uv: { north: { uv: [4, 4], uv_size: [4, 4] } } }))
    await whenSettled()
    const target = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 16, height: 16 }),
      setPointerCapture: vi.fn(),
      hasPointerCapture: () => false
    }
    const event = (x: number, y: number) =>
      ({
        button: 0,
        pointerId: 3,
        clientX: x,
        clientY: y,
        currentTarget: target
      }) as unknown as PointerEvent
    // The far corner at [8, 8] grows and then flips the face.
    h.edits.onUvPointerDown(event(8, 8))
    h.edits.onUvPointerMove(event(2, 10))
    h.edits.onUvPointerUp(event(2, 10))
    if (!isFaceUv(h.cube.uv)) throw new Error('expected per-face UV')
    expect(h.cube.uv.north).toEqual({ uv: [4, 4], uv_size: [-2, 6] })
    expect(h.historyLabels).toContain('Resize UV')
  })

  it('moves the selected faces by whole texels, finer with Shift', async () => {
    const h = createHarness(makeCube({ uv: { north: { uv: [4, 4], uv_size: [4, 4] } } }))
    await whenSettled()
    const target = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 64, height: 64 }),
      setPointerCapture: vi.fn(),
      hasPointerCapture: () => false
    }
    // Four screen pixels a texel, as the map draws by default.
    const event = (x: number, y: number, shiftKey = false) =>
      ({
        button: 0,
        pointerId: 4,
        clientX: x * 4,
        clientY: y * 4,
        shiftKey,
        currentTarget: target
      }) as unknown as PointerEvent
    h.edits.onUvPointerDown(event(6, 6))
    h.edits.onUvPointerMove(event(7.4, 6.2))
    if (!isFaceUv(h.cube.uv)) throw new Error('expected per-face UV')
    expect(h.cube.uv.north?.uv).toEqual([5, 4])
    h.edits.onUvPointerMove(event(7.5, 6.25, true))
    expect(h.cube.uv.north?.uv).toEqual([5.5, 4.25])
    h.edits.onUvPointerUp(event(7.5, 6.25))
    expect(h.historyLabels).toContain('Move UV')
  })

  it('copies a face and pastes it, raising the format for a turned face', async () => {
    const h = createHarness(
      makeCube({ uv: { north: { uv: [1, 1], uv_size: [2, 2], uv_rotation: 90 }, south: {} } })
    )
    await whenSettled()
    h.edits.copyFace()
    h.edits.selectFace('south')
    await whenSettled()
    h.edits.pasteFaces()
    if (!isFaceUv(h.cube.uv)) throw new Error('expected per-face UV')
    expect(h.cube.uv.south).toEqual({ uv: [1, 1], uv_size: [2, 2], uv_rotation: 90 })
    expect(h.document()!.formatVersion).toBe('1.21.0')
  })

  it.each(['move paint', 'click corner', 'click fractional corner'])(
    'uses the original UV bounds for an overlong tuple on %s',
    async operation => {
      const north =
        operation === 'move paint'
          ? { uv: [8, 8], uv_size: [2, 2, 7] }
          : operation === 'click fractional corner'
            ? { uv: [8.25, 8.25, 7], uv_size: [4, 4] }
            : { uv: [8, 8, 7], uv_size: [4, 4] }
      const parsed = parseGeometryDocument({
        'minecraft:geometry': [
          {
            description: { identifier: 'geometry.test' },
            bones: [
              {
                name: 'body',
                cubes: [{ ...makeCube(), uv: { north, south: { uv: [10, 8], uv_size: [2, 2] } } }]
              }
            ]
          }
        ]
      })!
      const h = createHarness(parsed.geometries[0]!.bones[0]!.cubes[0]!)
      const moved = vi.fn()
      h.edits.setFacesMovedListener(moved)
      h.edits.setMoveTextureWithUv(true)
      await whenSettled()
      const target = {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 256, height: 256 }),
        setPointerCapture: vi.fn(),
        hasPointerCapture: () => false
      }
      const event = (at: number) =>
        ({
          button: 0,
          pointerId: 5,
          clientX: at * 16,
          clientY: at * 16,
          currentTarget: target
        }) as unknown as PointerEvent
      if (operation === 'move paint') {
        h.edits.onUvPointerDown(event(9))
        h.edits.onUvPointerMove(event(3))
        h.edits.onUvPointerUp(event(3))
        expect(moved).toHaveBeenCalledWith([
          { from: { x: 8, y: 8, width: 2, height: 2 }, to: [2, 2] }
        ])
      } else {
        const rect = h.edits.selectedRect()!
        const corner = event(
          operation === 'click fractional corner' ? rect.uv[0] : rect.uv[0] + rect.size[0]
        )
        h.edits.onUvPointerDown(corner)
        h.edits.onUvPointerUp(corner)
        const saved = JSON.parse(serializeGeometryDocument(h.document()!))['minecraft:geometry'][0]
        expect(saved.bones[0].cubes[0].uv.north).toEqual(north)
      }
    }
  )

  it('drags the face a press lands on and tells where its paint goes', async () => {
    const h = createHarness(
      makeCube({
        uv: { north: { uv: [0, 0], uv_size: [4, 4] }, south: { uv: [8, 8], uv_size: [4, 4] } }
      })
    )
    await whenSettled()
    const moved = vi.fn()
    h.edits.setFacesMovedListener(moved)
    h.edits.setMoveTextureWithUv(true)
    await whenSettled()
    const target = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 64, height: 64 }),
      setPointerCapture: vi.fn(),
      hasPointerCapture: () => false
    }
    const event = (x: number, y: number) =>
      ({
        button: 0,
        pointerId: 5,
        clientX: x * 4,
        clientY: y * 4,
        currentTarget: target
      }) as unknown as PointerEvent
    h.edits.onUvPointerDown(event(10, 10))
    h.edits.onUvPointerMove(event(12, 11))
    h.edits.onUvPointerUp(event(12, 11))
    if (!isFaceUv(h.cube.uv)) throw new Error('expected per-face UV')
    expect(h.cube.uv.south?.uv).toEqual([10, 9])
    expect(h.cube.uv.north?.uv).toEqual([0, 0])
    expect(moved).toHaveBeenCalledWith([{ from: { x: 8, y: 8, width: 4, height: 4 }, to: [10, 9] }])
  })
})

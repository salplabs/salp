import { whenSettled } from '~/runtime/settled'
import { describe, expect, it, vi } from 'vitest'
import { createMemo as createDerived, createSignal as createCell } from '@solidjs/signals'
import {
  useModelViewportEdits,
  type ViewportTransformPayload,
  type UseModelViewportEditsOptions
} from './runtime/useModelViewportEdits'
import {
  parseGeometryDocument,
  serializeGeometryDocument,
  type AnimationDocument,
  type EditableBone
} from '@salplabs/editor-model'
import type { ModelSidePanel } from './runtime/useModelSelectionState'
import { makeBone } from '../../../test/modelBone'

function createHarness(
  boneList: EditableBone[] = [makeBone('body', { pivot: [0, 0, 0], cubes: [] })],
  animate?: UseModelViewportEditsOptions['animate']
) {
  const bones = createCell(boneList)
  const selectedBoneName = createCell<string | null>(null)
  const selectedBoneGroup = createCell<string[]>([])
  const selectedCubeIndex = createCell<number | null>(null)
  const selectedLocatorName = createCell<string | null>(null)
  const selectedFace = createCell<'north' | 'south' | 'east' | 'west' | 'up' | 'down'>('north')
  const sidePanel = createCell<ModelSidePanel>(animate ? 'animate' : 'none')
  const tool = createCell<'select' | 'move' | 'rotate' | 'scale' | 'pivot'>('move')
  const snap = createCell(false)
  const snapStep = createCell(1)
  /** Extra selected cube indexes inside the selected bone. */
  const extraCubes = createCell<number[]>([])
  const selectedCubes = createDerived(() => {
    const bone = bones[0]().find(entry => entry.name === selectedBoneName[0]())
    const index = selectedCubeIndex[0]()
    if (!bone || index === null) return []
    return [index, ...extraCubes[0]()].flatMap(index =>
      bone.cubes[index] ? [{ bone, index, cube: bone.cubes[index]! }] : []
    )
  })
  const mutations: { label: string | undefined; action: () => void }[] = []
  const mutate = (action: () => void, label?: string) => {
    mutations.push({ label, action })
    action()
  }
  const selectBone = vi.fn()
  const selectCube = vi.fn()
  const selectLocator = vi.fn()
  const toggleSelection = vi.fn()
  const emitState = vi.fn()
  const beginGesture = vi.fn()
  const endGesture = vi.fn()
  const clearSelection = () => {
    selectedBoneName[1](null)
    selectedCubeIndex[1](null)
    selectedLocatorName[1](null)
    selectedBoneGroup[1]([])
    emitState()
  }

  const edits = useModelViewportEdits({
    sidePanel: sidePanel[0],
    animate,
    tool,
    snap,
    snapStep: snapStep[0],
    bones: bones[0],
    selectedBoneName,
    selectedBoneGroup,
    selectedCubeIndex,
    selectedCubes,
    selectedLocatorName,
    selectedFace,
    isElementLocked: () => false,
    selectBone,
    selectCube,
    selectLocator,
    toggleSelection,
    clearSelection,
    boneSubtree: bone => [bone],
    selectedBoneRoots: () => boneList.filter(bone => !bone.parent),
    snapModelValue: value => Math.round(value * 100) / 100,
    emitState,
    mutate,
    beginGesture,
    endGesture
  })

  return {
    edits,
    beginGesture,
    endGesture,
    bones,
    sidePanel,
    tool,
    snap,
    snapStep,
    extraCubes,
    toggleSelection,
    selectedBoneName,
    selectedBoneGroup,
    selectedCubeIndex,
    selectedFace,
    mutations,
    selectBone,
    selectCube,
    emitState
  }
}

describe('useModelViewportEdits', () => {
  it.each([
    { ids: ['qa:clip'], stops: true },
    { ids: ['qa:clip', 'qa:other'], stops: false }
  ])(
    'stops animation transport only when a pose command removes the final playing clip: $ids',
    async ({ ids, stops }) => {
      const viewer = {}
      const animate: NonNullable<UseModelViewportEditsOptions['animate']> = {
        playing: () => true,
        playingAnimationIds: createCell([...ids]),
        selectedAnimation: createCell<string | null>('qa:clip'),
        animationDocument: createCell<AnimationDocument | null>(null),
        animateTime: createCell(0),
        selectedKeyframeTime: createCell<number | null>(null),
        selectedKeyframeChannel: createCell<'position' | 'rotation' | 'scale'>('position'),
        selectedAnimationMarker: createCell<{
          channel: 'position' | 'rotation' | 'scale'
          time: number
          bones: string[]
        } | null>(null),
        posedBoneNames: createCell<string[]>([]),
        animateStatus: createCell<string | null>(null),
        capturePoses: () => null,
        applyDocument: vi.fn(),
        stopViewerClip: vi.fn(),
        stopTransport: vi.fn(),
        getViewer: () => viewer,
        seek: vi.fn()
      }
      const h = createHarness(undefined, animate)
      h.edits.onViewportTransform({
        selection: { bone: 'body', cube: null },
        mode: 'move',
        position: [1, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1]
      })
      // Transport is a command consequence; it must not wait for native publication.
      expect(animate.stopViewerClip).toHaveBeenCalledWith(viewer, 'qa:clip')
      expect(animate.stopTransport).toHaveBeenCalledTimes(stops ? 1 : 0)
      await whenSettled()
      expect(animate.playingAnimationIds[0]()).toEqual(ids.filter(id => id !== 'qa:clip'))
    }
  )

  it('clears selection and returns to the select tool when clicking empty space', async () => {
    const h = createHarness()
    h.selectedBoneName[1]('body')
    h.selectedCubeIndex[1](0)

    h.edits.onViewportSelect(null)
    await whenSettled()

    expect(h.selectedBoneName[0]()).toBeNull()
    expect(h.selectedCubeIndex[0]()).toBeNull()
    expect(h.tool[0]()).toBe('select')
    expect(h.emitState).toHaveBeenCalled()
  })

  it('keeps the animate panel open and only picks the posed bone', () => {
    const h = createHarness()
    h.sidePanel[1]('animate')

    h.edits.onViewportSelect({ bone: 'body', cube: null })

    expect(h.selectBone).toHaveBeenCalledWith(expect.objectContaining({ name: 'body' }))
    expect(h.tool[0]()).toBe('move')
  })

  it('selects a cube with its face and switches to the move tool', async () => {
    const cube = {
      origin: [0, 0, 0] as [number, number, number],
      size: [1, 1, 1] as [number, number, number],
      uv: [0, 0] as [number, number]
    }
    const h = createHarness([makeBone('body', { cubes: [cube] })])

    h.edits.onViewportSelect({ bone: 'body', cube: 0, face: 'east' })
    await whenSettled()

    expect(h.selectCube).toHaveBeenCalledWith(expect.objectContaining({ name: 'body' }), 0)
    expect(h.selectedFace[0]()).toBe('east')
    expect(h.tool[0]()).toBe('move')
  })

  it.each(['nose', ''])('moves only the selected locator named "%s"', name => {
    const locator = {
      offset: [2, 3, 4] as [number, number, number],
      sourceShape: 'object' as const
    }
    const bone = makeBone('body', { pivot: [0, 0, 0], locators: { [name]: locator } })
    const h = createHarness([bone])

    const payload: ViewportTransformPayload = {
      selection: { bone: 'body', cube: null, locator: name },
      mode: 'move',
      position: [1, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1]
    }
    h.edits.onViewportTransform(payload)

    // Preview +X maps to authored −X (Blockbench/Bedrock reflection).
    expect(bone.pivot).toEqual([0, 0, 0])
    expect(locator.offset).toEqual([1, 3, 4])
    expect(locator.sourceShape).toBe('object')
    expect(h.mutations.some(entry => entry.label === 'Transform')).toBe(true)
  })

  it.each(['scale', 'move', 'pivot', 'resize'] as const)(
    'saves only transformed vectors on a cube with extra coordinates during %s',
    async tool => {
      const origin = [0, 0, 0, 99]
      const pivot = [2, 2, 2, 77]
      const document = parseGeometryDocument({
        'minecraft:geometry': [
          { bones: [{ name: 'body', cubes: [{ origin, pivot, size: [2, 2, 2], uv: [0, 0] }] }] }
        ]
      })!
      const h = createHarness(document.geometries[0]!.bones)
      h.tool[1](tool === 'resize' ? 'scale' : tool)
      await whenSettled()
      h.edits.onViewportTransform({
        selection: { bone: 'body', cube: 0 },
        mode: tool === 'pivot' || tool === 'move' ? 'move' : 'scale',
        position: [0, 1, 0],
        rotation: [0, 0, 0],
        scale: [2, 2, 2],
        ...(tool === 'resize' ? { resize: { axis: 1 as const, side: -1 as const, amount: 1 } } : {})
      })
      const saved = JSON.parse(serializeGeometryDocument(document))['minecraft:geometry'][0]
        .bones[0].cubes[0]
      expect(saved.origin).toEqual(
        { scale: [-1, -1, -1], move: [0, 1, 0], pivot: origin, resize: [0, -1, 0] }[tool]
      )
      expect(saved.pivot).toEqual(
        tool === 'resize' ? pivot : tool === 'scale' ? [3, 3, 3] : [2, 3, 2]
      )
    }
  )

  it('translates a cube origin plus its custom pivot together', () => {
    const cube = {
      origin: [0, 0, 0] as [number, number, number],
      size: [2, 2, 2] as [number, number, number],
      uv: [0, 0] as [number, number],
      pivot: [1, 0, 0] as [number, number, number]
    }
    const h = createHarness([makeBone('body', { cubes: [cube] })])

    h.edits.onViewportTransform({
      selection: { bone: 'body', cube: 0 },
      mode: 'move',
      position: [2, 1, -1],
      rotation: [0, 0, 0],
      scale: [1, 1, 1]
    })

    // Preview deltas are converted to Bedrock axes before writing authoring data.
    expect(cube.origin).toEqual([-2, 1, -1])
    expect(cube.pivot).toEqual([-1, 1, -1])
  })

  it('scales a cube around its visible center', () => {
    const cube = {
      origin: [0, 0, 0] as [number, number, number],
      size: [2, 2, 2] as [number, number, number],
      uv: [0, 0] as [number, number]
    }
    const h = createHarness([makeBone('body', { cubes: [cube] })])

    h.edits.onViewportTransform({
      selection: { bone: 'body', cube: 0 },
      mode: 'scale',
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [2, 2, 2]
    })

    expect(cube.size).toEqual([4, 4, 4])
    expect(cube.origin).toEqual([-1, -1, -1])
  })

  it('grows a cube from one face only', () => {
    const cube = {
      origin: [0, 0, 0] as [number, number, number],
      size: [2, 2, 2] as [number, number, number],
      uv: [0, 0] as [number, number]
    }
    const h = createHarness([makeBone('body', { cubes: [cube] })])
    const resize = (axis: 0 | 1 | 2, side: 1 | -1, amount: number) =>
      h.edits.onViewportTransform({
        selection: { bone: 'body', cube: 0 },
        mode: 'scale',
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        resize: { axis, side, amount }
      })
    // Dragging the top face up: taller, bottom where it was.
    resize(1, 1, 3)
    expect(cube.size).toEqual([2, 5, 2])
    expect(cube.origin).toEqual([0, 0, 0])
    // Dragging the bottom face down grows downward.
    resize(1, -1, 1)
    expect(cube.size).toEqual([2, 6, 2])
    expect(cube.origin).toEqual([0, -1, 0])
    // The viewer reflects X: its +X face is the cube's −X face.
    resize(0, 1, 2)
    expect(cube.size).toEqual([4, 6, 2])
    expect(cube.origin).toEqual([-2, -1, 0])
  })

  it('never applies an unresolved locator drag to a different bone with the same name', () => {
    const first = makeBone('b', { pivot: [0, 0, 0] })
    const second = makeBone('b', { locators: { '': { offset: [0, 0, 0] } } })
    const h = createHarness([first, second])
    const move = (x: number): ViewportTransformPayload => ({
      selection: { bone: 'b', cube: null, locator: '' },
      mode: 'move',
      position: [x, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1]
    })
    h.edits.onViewportTransformLive(move(1))
    h.edits.onViewportTransformLive(move(2))
    h.edits.onViewportTransform(move(0))
    expect(first.pivot).toEqual([0, 0, 0])
    expect(h.mutations).toHaveLength(0)
  })

  it('shows a drag live from where it began, then commits it as one edit', () => {
    const cube = {
      origin: [0, 0, 0] as [number, number, number],
      size: [2, 2, 2] as [number, number, number],
      uv: [0, 0] as [number, number]
    }
    const h = createHarness([makeBone('body', { cubes: [cube] })])
    const move = (y: number) => ({
      selection: { bone: 'body', cube: 0 },
      mode: 'move' as const,
      position: [0, y, 0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      scale: [1, 1, 1] as [number, number, number]
    })
    h.edits.onViewportTransformLive(move(1))
    h.edits.onViewportTransformLive(move(3))
    // Each step applies the drag's total to where it began, not on top of the last.
    expect(h.bones[0]()[0]!.cubes[0]!.origin).toEqual([0, 3, 0])
    expect(h.beginGesture).toHaveBeenCalledTimes(1)
    h.edits.onViewportTransform(move(4))
    expect(h.endGesture).toHaveBeenCalledTimes(1)
    expect(h.bones[0]()[0]!.cubes[0]!.origin).toEqual([0, 4, 0])
  })

  it('restores per-face UV sizes, locators, and bone transforms accurately across live drag steps', () => {
    const cube = {
      origin: [0, 0, 0] as [number, number, number],
      size: [2, 2, 2] as [number, number, number],
      uv: {
        north: { uv: [0, 0] as [number, number], uv_size: [2, 2] as [number, number] },
        up: { uv: [2, 0] as [number, number], uv_size: [2, 2] as [number, number] }
      }
    }
    const locator = {
      offset: [1, 2, 3] as [number, number, number],
      sourceShape: 'array' as const
    }
    const bone = makeBone('body', { pivot: [0, 0, 0], cubes: [cube], locators: { tip: locator } })
    const h = createHarness([bone])

    // Live face resize: uv_size follows size from the drag start, not cumulatively.
    const resize = (amount: number) => ({
      selection: { bone: 'body', cube: 0 },
      mode: 'scale' as const,
      position: [0, 0, 0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      scale: [1, 1, 1] as [number, number, number],
      resize: { axis: 1 as const, side: 1 as const, amount }
    })
    h.edits.onViewportTransformLive(resize(2))
    expect(cube.size).toEqual([2, 4, 2])
    expect(cube.uv.north.uv_size).toEqual([2, 4])
    h.edits.onViewportTransformLive(resize(5))
    expect(cube.size).toEqual([2, 7, 2])
    expect(cube.uv.north.uv_size).toEqual([2, 7])
    h.edits.onViewportTransform(resize(3))
    expect(cube.size).toEqual([2, 5, 2])
    expect(cube.uv.north.uv_size).toEqual([2, 5])

    // Live locator drag restores sourceShape and offset cleanly.
    const moveLocator = (y: number) => ({
      selection: { bone: 'body', cube: null, locator: 'tip' },
      mode: 'move' as const,
      position: [0, y, 0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      scale: [1, 1, 1] as [number, number, number]
    })
    h.edits.onViewportTransformLive(moveLocator(4))
    expect(locator.offset).toEqual([1, 6, 3])
    h.edits.onViewportTransform(moveLocator(1))
    expect(locator.offset).toEqual([1, 3, 3])

    // Live bone rotate restores rotation cleanly without touching cubes.
    const rotBone = (rx: number) => ({
      selection: { bone: 'body', cube: null },
      mode: 'rotate' as const,
      position: [0, 0, 0] as [number, number, number],
      rotation: [rx, 0, 0] as [number, number, number],
      scale: [1, 1, 1] as [number, number, number]
    })
    h.edits.onViewportTransformLive(rotBone(30))
    expect(bone.rotation).toEqual([-30, 0, 0])
    h.edits.onViewportTransform(rotBone(15))
    expect(bone.rotation).toEqual([-15, 0, 0])
  })

  it('ignores no-op transforms before mutating anything', () => {
    const h = createHarness([
      makeBone('body', {
        cubes: [
          {
            origin: [0, 0, 0] as [number, number, number],
            size: [1, 1, 1] as [number, number, number],
            uv: [0, 0] as [number, number]
          }
        ]
      })
    ])

    h.edits.onViewportTransform({
      selection: { bone: 'body', cube: 0 },
      mode: 'move',
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1]
    })

    expect(h.mutations).toHaveLength(0)
    expect(h.emitState).not.toHaveBeenCalled()
  })

  it('applies authored transform to every selected root once for group moves', () => {
    const parentBone = makeBone('parent', { pivot: [0, 0, 0] })
    const childBone = makeBone('child', { parent: 'parent', pivot: [0, 0, 0] })
    const h = createHarness([parentBone, childBone])
    h.selectedBoneGroup[1](['parent', 'child'])

    h.edits.onViewportTransform({
      selection: { bone: 'parent', cube: null },
      mode: 'rotate',
      position: [0, 0, 0],
      rotation: [90, 0, 0],
      scale: [1, 1, 1]
    })

    // Preview rotation flips X/Y into authored Bedrock axes.
    expect(parentBone.rotation).toEqual([-90, 0, 0])
    expect(childBone.rotation).toBeUndefined()
  })

  it('routes pivot-tool moves to the bone pivot instead of the subtree', () => {
    const h = createHarness([makeBone('body', { pivot: [1, 2, 3] })])
    h.tool[1]('pivot')

    h.edits.onViewportTransform({
      selection: { bone: 'body', cube: null },
      mode: 'move',
      position: [-1, 0, -0.5],
      rotation: [0, 0, 0],
      scale: [1, 1, 1]
    })

    expect(h.bones[0]()[0]!.pivot).toEqual([2, 2, 2.5])
  })

  it('toggles elements on Shift/Ctrl-click and keeps the selection on empty clicks', async () => {
    const cube = {
      origin: [0, 0, 0] as [number, number, number],
      size: [1, 1, 1] as [number, number, number],
      uv: [0, 0] as [number, number]
    }
    const h = createHarness([makeBone('body', { cubes: [cube] })])
    h.selectedBoneName[1]('body')
    await whenSettled()

    h.edits.onViewportSelect({ bone: 'body', cube: 0 }, { additive: true })
    expect(h.toggleSelection).toHaveBeenCalledWith({ kind: 'cube', bone: 'body', index: 0 })

    h.edits.onViewportSelect(null, { additive: true })
    expect(h.selectedBoneName[0]()).toBe('body')
  })

  it('moves every selected cube by the gizmo delta', async () => {
    const a = {
      origin: [0, 0, 0] as [number, number, number],
      size: [1, 1, 1] as [number, number, number],
      uv: [0, 0] as [number, number]
    }
    const b = {
      origin: [4, 0, 0] as [number, number, number],
      size: [1, 1, 1] as [number, number, number],
      uv: [0, 0] as [number, number]
    }
    const h = createHarness([makeBone('body', { cubes: [a, b] })])
    h.selectedBoneName[1]('body')
    h.selectedCubeIndex[1](0)
    h.extraCubes[1]([1])
    await whenSettled()

    h.edits.onViewportTransform({
      selection: { bone: 'body', cube: 0 },
      mode: 'move',
      position: [0, 2, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1]
    })

    expect(a.origin).toEqual([0, 2, 0])
    expect(b.origin).toEqual([4, 2, 0])
    expect(h.mutations.at(-1)?.label).toBe('Transform 2 cubes')
  })

  it('snaps moves to the configured increment', async () => {
    const cube = {
      origin: [0, 0, 0] as [number, number, number],
      size: [1, 1, 1] as [number, number, number],
      uv: [0, 0] as [number, number]
    }
    const h = createHarness([makeBone('body', { cubes: [cube] })])
    h.snap[1](true)
    h.snapStep[1](0.25)
    await whenSettled()

    h.edits.onViewportTransform({
      selection: { bone: 'body', cube: 0 },
      mode: 'move',
      position: [0, 1.3, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1]
    })

    expect(cube.origin).toEqual([0, 1.25, 0])
  })
})

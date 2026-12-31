// @vitest-environment jsdom
import { whenSettled } from '~/runtime/settled'
import { describe, expect, it, vi } from 'vitest'
import { createSignal as createCell } from '@solidjs/signals'
import { createGeometryCommands } from './runtime/geometryCommands'
import { useModelSelectionState } from './runtime/useModelSelectionState'
import { useModelOutlinerDnd } from './runtime/useModelOutlinerDnd'
import { parseGeometryDocument, serializeGeometryDocument } from '@salplabs/editor-model'
import type {
  AnimationDocument,
  AnimationTransformChannel,
  ModelClipboardPayload,
  EditableBone,
  EditableGeometry,
  GeometryDocument,
  OutlinerPoint
} from '@salplabs/editor-model'
import { makeBone } from '../../../test/modelBone'

function createHarness(boneList: EditableBone[] = [makeBone('body')]) {
  const geometry: EditableGeometry = {
    description: { identifier: 'test:geo' },
    bones: boneList
  }
  const selection = useModelSelectionState({
    document: createCell<GeometryDocument | null>({
      formatVersion: '1.21.0',
      legacy: false,
      extras: {},
      geometries: [geometry]
    }),
    storedModelView: {},
    sidePanel: () => 'none',
    isElementLocked: () => false,
    emitState: vi.fn(),
    getPreview: () => null,
    getViewPersistExtras: () => ({
      texturePath: null,
      uvPxPerTexel: 4,
      layout: { open: {}, collapsed: {}, sizes: {}, activeMobileTab: null },
      selectedAnimation: null,
      animateTime: 0
    }),
    writeSessionModelView: vi.fn()
  })
  const { selectedBoneName, selectedCubeIndex, selectedLocatorName } = selection
  const mutateLabels: string[] = []
  const setBoneExpanded = vi.fn()

  const dnd = useModelOutlinerDnd({
    ...selection,
    isElementLocked: () => false,
    boneDepth: bone => (bone.parent ? 1 : 0),
    setBoneExpanded,
    mutate: action => {
      mutateLabels.push('mutate')
      action()
    }
  })

  return {
    dnd,
    selection,
    geometry,
    bones: boneList,
    selectedBoneName,
    selectedCubeIndex,
    selectedLocatorName,
    setBoneExpanded,
    mutateLabels
  }
}

function geometryCommands(h: ReturnType<typeof createHarness>) {
  return createGeometryCommands({
    ...h.selection,
    isElementLocked: () => false,
    mutate: action => action(),
    modelClipboard: createCell<ModelClipboardPayload | null>(null),
    animateStatus: createCell<string | null>(null),
    emitState: vi.fn(),
    sidePanel: createCell<'none' | 'texture' | 'animate'>('none'),
    selectedAnimationMarker: createCell<{
      channel: AnimationTransformChannel
      time: number
      bones: string[]
    } | null>(null),
    onAnimateRemoveMarker: vi.fn(),
    animationDocument: createCell<AnimationDocument | null>(null),
    selectedAnimation: createCell<string | null>(null),
    selectedKeyframeTime: createCell<number | null>(null),
    applyAnimationDocument: vi.fn(),
    clearSelectedKeyframe: vi.fn()
  })
}

function point(overrides: Partial<OutlinerPoint> = {}): OutlinerPoint {
  return {
    clientX: 0,
    clientY: 0,
    el: {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 })
    } as HTMLElement,
    ...overrides
  }
}

function startBoneDrag(h: ReturnType<typeof createHarness>, name: string) {
  h.dnd.startOutlinerDrag({ kind: 'bone', name })
}

describe('useModelOutlinerDnd', () => {
  it('only reads ancestors while hovering the same bone repeatedly', () => {
    const unrelated = makeBone('other')
    const getParent = vi.fn(() => undefined)
    Object.defineProperty(unrelated, 'parent', { get: getParent })
    const h = createHarness([makeBone('root'), makeBone('child'), unrelated])
    startBoneDrag(h, 'child')
    getParent.mockClear()
    for (let i = 0; i < 20; i++) h.dnd.onBoneDragOver(point({ clientX: 200 }), 0, 'root')
    expect(getParent).not.toHaveBeenCalled()
  })

  it('saves a dropped parent over a malformed raw value', () => {
    const document = parseGeometryDocument({
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.test' },
          bones: [{ name: 'a' }, { name: 'b', parent: null }]
        }
      ]
    })!
    const h = createHarness(document.geometries[0]!.bones)
    h.dnd.moveBone('b', 1, 'a')
    expect(
      JSON.parse(serializeGeometryDocument(document))['minecraft:geometry'][0].bones[1].parent
    ).toBe('a')
  })

  it('keeps every locator name when rebuilding the source and destination on a drop', () => {
    const document = parseGeometryDocument({
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.test' },
          bones: [
            { name: 'a', locators: { ['__proto__']: [1, 2, 3], normal: [4, 5, 6] } },
            { name: 'b', locators: { ['__proto__']: [7, 8, 9] } }
          ]
        }
      ]
    })!
    const h = createHarness(document.geometries[0]!.bones)
    h.dnd.moveLocator('a', 'normal', 'b', 0)
    const bones = JSON.parse(serializeGeometryDocument(document))['minecraft:geometry'][0].bones
    expect(bones[0].locators).toEqual({ ['__proto__']: [1, 2, 3] })
    expect(bones[1].locators).toEqual({ normal: [4, 5, 6], ['__proto__']: [7, 8, 9] })
  })

  it('moves a locator whose name is inherited by ordinary objects', () => {
    const source = makeBone('a', { locators: { ['__proto__']: { offset: [0, 1, 2] } } })
    const target = makeBone('b', { locators: { tip: { offset: [4, 5, 6] } } })
    const h = createHarness([source, target])
    h.dnd.moveLocator('a', '__proto__', 'b', 0)
    expect(Object.keys(target.locators!)).toEqual(['__proto__', 'tip'])
  })

  it('deletes only the dropped locator even when its name is empty', async () => {
    const source = makeBone('a', { locators: { '': { offset: [1, 2, 3] } } })
    const target = makeBone('b')
    const h = createHarness([source, target])
    h.dnd.moveLocator('a', '', 'b', 0)
    await whenSettled()
    expect(Object.keys(target.locators!)).toEqual([''])
    const commands = geometryCommands(h)
    commands.deleteSelection()
    expect(h.geometry.bones.map(bone => bone.name)).toEqual(['a', 'b'])
    expect(target.locators).toBeUndefined()
  })

  it.each([true, false])(
    'does not delete two identically named bones after one drop (preselected %s)',
    async preselected => {
      const h = createHarness([makeBone('a'), makeBone('b'), makeBone('b')])
      if (preselected) h.selection.selectBone(h.bones[1]!)
      await whenSettled()
      startBoneDrag(h, 'b')
      h.dnd.onBoneDrop(point({ clientX: 200 }), 0, 'a')
      h.dnd.onOutlinerDragEnd()
      await whenSettled()
      geometryCommands(h).deleteSelection()
      expect(h.geometry.bones.map(bone => bone.name)).toEqual(['a', 'b', 'b'])
      expect(h.mutateLabels).toHaveLength(0)
    }
  )

  it.each(['cube', 'locator'] as const)(
    'leaves both %s rows intact after an ambiguous drop',
    async kind => {
      const parent = (x: number) =>
        makeBone('b', {
          cubes: [{ origin: [x, 0, 0], size: [1, 1, 1], uv: [0, 0] }],
          locators: { tip: { offset: [x, 0, 0] } }
        })
      const first = parent(1)
      const h = createHarness([makeBone('a'), first, parent(2)])
      const before = structuredClone(h.geometry)
      if (kind === 'cube') h.selection.selectCube(first, 0)
      else h.selection.selectLocator(first, 'tip')
      await whenSettled()
      h.dnd.startOutlinerDrag(
        kind === 'cube' ? { kind, bone: 'b', index: 0 } : { kind, bone: 'b', name: 'tip' }
      )
      h.dnd.onBoneDrop(point(), 0, 'a')
      h.dnd.onOutlinerDragEnd()
      await whenSettled()
      geometryCommands(h).deleteSelection()
      expect(h.geometry).toEqual(before)
    }
  )

  it.each(['b', 'root'])(
    'refuses to cut %s when a name in its subtree is ambiguous',
    async name => {
      const h = createHarness([
        makeBone('a'),
        makeBone('root'),
        makeBone('b', { parent: 'root' }),
        makeBone('b')
      ])
      h.selection.selectBone(h.bones.find(bone => bone.name === name)!)
      await whenSettled()
      startBoneDrag(h, name)
      h.dnd.onBoneDrop(point({ clientX: 200 }), 0, 'a')
      h.dnd.onOutlinerDragEnd()
      await whenSettled()
      const before = structuredClone(h.geometry)
      const cut = geometryCommands(h).cutSelection()
      expect(h.geometry).toEqual(before)
      expect(cut).toBe(false)
    }
  )

  it('refuses to start a drag for locked elements', () => {
    const bones = [makeBone('locked'), makeBone('free')]
    const h = createHarness(bones)
    const lockedDnd = useModelOutlinerDnd({
      ...h.selection,
      isElementLocked: bone => bone === 'locked',
      boneDepth: () => 0,
      setBoneExpanded: vi.fn(),
      mutate: action => action()
    })
    expect(lockedDnd.startOutlinerDrag({ kind: 'bone', name: 'locked' })).toBe(false)
    lockedDnd.onBoneDragOver(point({ clientX: 200 }), 1, 'free')
    expect(lockedDnd.outlinerDropHint[0]()).toBeNull()
    expect(lockedDnd.startOutlinerDrag({ kind: 'bone', name: 'free' })).toBe(true)
  })

  it('reparents a dropped bone under the hovered parent on drag end', async () => {
    const bones = [makeBone('parent'), makeBone('child')]
    const h = createHarness(bones)

    h.selection.selectBone(bones[0]!)
    await whenSettled()
    startBoneDrag(h, 'child')
    h.dnd.onBoneDragOver(point({ clientX: 200 }), 0, 'parent')
    await whenSettled()
    expect(h.dnd.outlinerDropHint[0]()).toEqual({
      kind: 'bone',
      index: 0,
      edge: 'after',
      parent: 'parent',
      depth: 1
    })

    h.dnd.onBoneDrop(point({ clientX: 200 }), 0, 'parent')
    await whenSettled()
    expect(h.dnd.outlinerDropHint[0]()).toBeNull()

    await h.dnd.onOutlinerDragEnd()

    expect(bones[1]!.parent).toBe('parent')
    expect(h.selectedBoneName[0]()).toBe('child')
    expect(h.selection.selectedBoneRoots()).toEqual([bones[1]])
    expect(h.setBoneExpanded).toHaveBeenCalledWith('parent', true)
  })

  it('finishes hovering over a pre-existing parent cycle', async () => {
    let reads = 0
    const a = makeBone('a')
    Object.defineProperty(a, 'parent', {
      get() {
        if (++reads > 10) throw new Error('Unbounded parent walk')
        return 'b'
      }
    })
    const h = createHarness([a, makeBone('b', { parent: 'a' }), makeBone('root')])
    startBoneDrag(h, 'root')
    h.dnd.onBoneDragOver(point({ clientX: 200 }), 0, 'a')
    await whenSettled()
    expect(h.dnd.outlinerDropHint[0]()).toMatchObject({ kind: 'bone', parent: 'a' })
  })

  it('rejects reparenting that would form a cycle', async () => {
    const bones = [makeBone('root'), makeBone('mid', { parent: 'root' })]
    const h = createHarness(bones)

    startBoneDrag(h, 'root')
    h.dnd.onBoneDragOver(point({ clientX: 200 }), 1, 'mid')
    h.dnd.onBoneDrop(point({ clientX: 200 }), 1, 'mid')
    await h.dnd.onOutlinerDragEnd()

    // Root cannot become a child of its own descendant; nothing moved.
    expect(bones[0]!.parent).toBeUndefined()
    expect(h.mutateLabels).toHaveLength(0)
  })

  it('moves cubes between bones and selects the drop position', async () => {
    const source = makeBone('source', {
      cubes: [
        { origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] },
        { origin: [2, 2, 2], size: [1, 1, 1], uv: [0, 0] }
      ]
    })
    const target = makeBone('target', { cubes: [] })
    const h = createHarness([source, target])

    h.selection.setOutlinerSelection(
      [
        { kind: 'cube', bone: 'source', index: 0 },
        { kind: 'cube', bone: 'source', index: 1 }
      ],
      null
    )
    await whenSettled()
    h.dnd.startOutlinerDrag({ kind: 'cube', bone: 'source', index: 0 })
    h.dnd.onCubeDrop(point(), 'target', 0)
    await h.dnd.onOutlinerDragEnd()

    expect(source.cubes).toHaveLength(1)
    expect(target.cubes).toHaveLength(1)
    expect(h.selectedBoneName[0]()).toBe('target')
    expect(h.selectedCubeIndex[0]()).toBe(0)
    expect(h.selectedLocatorName[0]()).toBeNull()
    expect(h.selection.selectedCubes().map(entry => entry.bone.name)).toEqual(['target'])
  })

  it('moves locators across bones without name collisions', async () => {
    const source = makeBone('source', { locators: { marker: { offset: [1, 1, 1] } } })
    const target = makeBone('target', {})
    const h = createHarness([source, target])

    h.selection.selectBone(source)
    await whenSettled()
    h.dnd.startOutlinerDrag({ kind: 'locator', bone: 'source', name: 'marker' })
    h.dnd.onLocatorDrop(point(), 'target', 0)
    await h.dnd.onOutlinerDragEnd()

    expect(source.locators).toBeUndefined()
    expect(target.locators?.marker).toBeDefined()
    expect(h.selectedLocatorName[0]()).toBe('marker')
    expect(h.selection.selectedBoneGroup[0]()).toEqual(['target'])
  })
  it('shows an append hint when hovering a bone row with a cube payload', async () => {
    const h = createHarness([
      makeBone('body', { cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] })
    ])

    h.dnd.startOutlinerDrag({ kind: 'cube', bone: 'body', index: 0 })
    h.dnd.onBoneDragOver(point(), 0, 'body')

    await whenSettled()
    expect(h.dnd.outlinerDropHint[0]()).toEqual({ kind: 'bone-append', bone: 'body' })
    h.dnd.clearOutlinerDropHint()
    await whenSettled()
    expect(h.dnd.outlinerDropHint[0]()).toBeNull()
  })

  it('clears a stale hint when a cube drag moves over a locator row', async () => {
    const h = createHarness([
      makeBone('body', {
        cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }],
        locators: { marker: { offset: [0, 0, 0] } }
      })
    ])
    h.dnd.startOutlinerDrag({ kind: 'cube', bone: 'body', index: 0 })
    h.dnd.onBoneDragOver(point(), 0, 'body')
    h.dnd.onLocatorDragOver(point(), 'body', 0)
    await whenSettled()
    expect(h.dnd.outlinerDropHint[0]()).toBeNull()
  })
})

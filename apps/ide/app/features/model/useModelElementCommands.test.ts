import { useModelSelectionState } from './runtime/useModelSelectionState'
import { whenSettled } from '~/runtime/settled'
import {
  createMemo as createDerived,
  createSignal as createCell,
  createSignal as createShallowCell
} from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import {
  parseGeometryDocument,
  serializeGeometryDocument,
  type GeometryDocument,
  type AnimationDocument
} from '@salpland/editor-model'
import {
  cubeCenter,
  useModelElementCommands,
  type ModelElementCommandContext
} from './runtime/useModelElementCommands'

function createContext() {
  const document = createCell<GeometryDocument>({
    formatVersion: '1.21.0',
    legacy: false,
    extras: {},
    geometries: [
      {
        description: { identifier: 'geometry.test' },
        bones: [
          {
            name: 'root',
            cubes: [
              { origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] },
              { origin: [4, 0, 0], size: [2, 2, 2], uv: [0, 0] }
            ],
            locators: { hand: { offset: [0, 1, 0] } }
          }
        ]
      }
    ]
  })
  const selectedBoneName = createCell<string | null>('root')
  const selectedCubeIndex = createCell<number | null>(0)
  const selectedLocatorName = createCell<string | null>(null)
  const lockedElements = createCell<Record<string, boolean>>({})
  const animationDocument = createShallowCell<AnimationDocument | null>(null)
  const animateStatus = createCell<string | null>(null)
  const currentBone = createDerived(
    () =>
      document[0]().geometries[0]!.bones.find(bone => bone.name === selectedBoneName[0]()) ?? null
  )
  const currentLocator = createDerived(() => {
    const bone = currentBone(),
      locator = selectedLocatorName[0]()
    return bone && locator ? (bone.locators?.[locator] ?? null) : null
  })
  const extraCubes = createCell<number[]>([])
  const selectedCubes = createDerived(() => {
    const bone = currentBone()
    const index = selectedCubeIndex[0]()
    if (!bone || index === null) return []
    return [index, ...extraCubes[0]()].flatMap(index =>
      bone.cubes[index] ? [{ bone, index, cube: bone.cubes[index]! }] : []
    )
  })
  const context: ModelElementCommandContext = {
    activeGeometry: createDerived(() => document[0]().geometries[0] ?? null),
    currentBone,
    currentLocator,
    selectedCubes,
    selectedBoneName,
    selectedLocatorName,
    lockedElements,
    animationDocument: animationDocument[0],
    animateStatus,
    mutate: action => action(),
    isElementLocked: () => false,
    emitState: vi.fn(),
    applyAnimationDocument: vi.fn(),
    renameOutlinerKeys: vi.fn(),
    locatorPatch: () => null,
    cubePatch: () => null,
    bonePatch: () => null
  }
  return { document, selectedCubeIndex, selectedLocatorName, extraCubes, context }
}

describe('useModelElementCommands', () => {
  it.each([
    { offset: [5, null, 7], axis: 1, value: '6' },
    { offset: [5, 6], axis: 2, value: '7' }
  ])(
    'retains the other bounds coordinates when repairing $offset',
    async ({ offset, axis, value }) => {
      const { document, context } = createContext()
      document[1](
        parseGeometryDocument({
          'minecraft:geometry': [{ description: { visible_bounds_offset: offset }, bones: [] }]
        })!
      )
      await whenSettled()
      useModelElementCommands(context).updateVisibleBoundsOffsetAxis(axis, value)
      const [saved] = JSON.parse(serializeGeometryDocument(document[0]()))['minecraft:geometry']
      expect(saved.description.visible_bounds_offset).toEqual([5, 6, 7])
    }
  )

  it('keeps the selection used by structure commands after renaming a bone', async () => {
    const { document, context } = createContext()
    const geometry = document[0]().geometries[0]!
    const model = createCell<GeometryDocument | null>(document[0]())
    const selection = useModelSelectionState({
      document: model,
      storedModelView: {},
      sidePanel: () => 'none',
      isElementLocked: () => false,
      emitState: vi.fn(),
      getPreview: () => null,
      writeSessionModelView: vi.fn(),
      getViewPersistExtras: () => ({
        texturePath: null,
        uvPxPerTexel: 4,
        layout: { open: {}, collapsed: {}, sizes: {}, activeMobileTab: null },
        selectedAnimation: null,
        animateTime: 0
      })
    })
    selection.selectBone(geometry.bones[0]!)
    await whenSettled()
    const commands = useModelElementCommands({ ...context, ...selection })
    commands.renameBone('torso')
    model[1]({ ...document[0]() })
    await whenSettled()
    expect(selection.selectedBoneRoots().map(bone => bone.name)).toEqual(['torso'])
    selection.setOutlinerSelection(
      [
        { kind: 'cube', bone: 'torso', index: 0 },
        { kind: 'cube', bone: 'torso', index: 1 }
      ],
      null
    )
    await whenSettled()
    commands.renameBone('body')
    model[1]({ ...document[0]() })
    await whenSettled()
    expect(selection.selectedCubes().map(entry => entry.index)).toEqual([1, 0])
  })

  it('terminates inspector reparenting when the file already has a parent cycle', () => {
    const { document, context } = createContext()
    let reads = 0
    const bones = document[0]().geometries[0]!.bones
    bones.push(
      {
        name: 'a',
        cubes: [],
        get parent() {
          if (++reads > 10) throw new Error('Unbounded parent walk')
          return 'b'
        }
      },
      { name: 'b', parent: 'a', cubes: [] }
    )
    useModelElementCommands(context).reparentBone('a')
    expect(bones[0]!.parent).toBe('a')
  })

  it('updates cube vectors through the shared command boundary', () => {
    const { document, context } = createContext()
    const { updateCubeVector } = useModelElementCommands(context)

    updateCubeVector('size', 1, '4')

    expect(document[0]().geometries[0]!.bones[0]!.cubes[0]!.size).toEqual([1, 4, 1])
  })

  it('renames locators without losing their selected element', async () => {
    const { document, selectedCubeIndex, selectedLocatorName, context } = createContext()
    selectedLocatorName[1]('hand')
    selectedCubeIndex[1](null)
    await whenSettled()
    const { renameLocator } = useModelElementCommands(context)

    renameLocator('main_hand')
    await whenSettled()

    expect(selectedLocatorName[0]()).toBe('main_hand')
    expect(document[0]().geometries[0]!.bones[0]!.locators).toHaveProperty('main_hand')
    expect(document[0]().geometries[0]!.bones[0]!.locators).not.toHaveProperty('hand')
  })

  it('applies cube edits to every selected cube', async () => {
    const { document, extraCubes, context } = createContext()
    extraCubes[1]([1])
    await whenSettled()
    const { updateCubeVector, updateCubeInflate } = useModelElementCommands(context)

    updateCubeVector('origin', 1, '3')
    updateCubeInflate('0.5')

    const cubes = document[0]().geometries[0]!.bones[0]!.cubes
    expect(cubes.map(cube => cube.origin[1])).toEqual([3, 3])
    expect(cubes.map(cube => cube.inflate)).toEqual([0.5, 0.5])
  })

  it('centers cube and bone pivots', async () => {
    const { document, extraCubes, context } = createContext()
    extraCubes[1]([1])
    await whenSettled()
    const { centerCubePivot, centerBonePivot } = useModelElementCommands(context)

    centerCubePivot()
    const bone = document[0]().geometries[0]!.bones[0]!
    expect(bone.cubes.map(cube => cube.pivot)).toEqual([
      [0.5, 0.5, 0.5],
      [5, 1, 1]
    ])

    centerBonePivot()
    expect(bone.pivot).toEqual([3, 1, 1])
  })

  it('keeps untouched pivot axes where the cube turns: its center, not its bone pivot', async () => {
    const { document, extraCubes, context } = createContext()
    const bone = document[0]().geometries[0]!.bones[0]!
    bone.pivot = [0, 7, 9]
    extraCubes[1]([1])
    bone.cubes[1]!.pivot = [2, 3, 4]
    await whenSettled()
    const center = cubeCenter(bone.cubes[0]!)

    useModelElementCommands(context).updateCubeVector('pivot', 0, '1')

    expect(bone.cubes[0]!.pivot).toEqual([1, center[1], center[2]])
    expect(bone.cubes[1]!.pivot).toEqual([1, 3, 4])
    expect(bone.pivot).toEqual([0, 7, 9])
  })

  it('uses the cube center when neither cube nor bone has a pivot', () => {
    const { document, context } = createContext()
    useModelElementCommands(context).updateCubeVector('pivot', 0, '1')
    expect(document[0]().geometries[0]!.bones[0]!.cubes[0]!.pivot).toEqual([1, 0.5, 0.5])
  })
})

import { restoreModelView } from './runtime/modelViewSettings'
import { useModelSelectionState } from './runtime/useModelSelectionState'
import { whenSettled } from '~/shared/settled'
import {
  createMemo as createDerived,
  createSignal as createCell,
  createSignal as createShallowCell
} from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import {
  setGeometryField,
  parseGeometryDocument,
  serializeGeometryDocument,
  type GeometryDocument,
  type AnimationDocument
} from '@salplabs/editor-model'
import {
  cubeCenter,
  useModelElementCommands,
  type ModelElementCommandContext
} from './runtime/useModelElementCommands'

function createContext() {
  const [document, setDocument] = createCell<GeometryDocument>({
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
  const [selectedBoneName, setSelectedBoneName] = createCell<string | null>('root')
  const [selectedCubeIndex, setSelectedCubeIndex] = createCell<number | null>(0)
  const [selectedLocatorName, setSelectedLocatorName] = createCell<string | null>(null)
  const [lockedElements, setLockedElements] = createCell<Record<string, boolean>>({})
  const [animationDocument] = createShallowCell<AnimationDocument | null>(null)
  const [, setAnimateStatus] = createCell<string | null>(null)
  const currentBone = createDerived(
    () => document().geometries[0]!.bones.find(bone => bone.name === selectedBoneName()) ?? null
  )
  const currentLocator = createDerived(() => {
    const bone = currentBone(),
      locator = selectedLocatorName()
    return bone && locator ? (bone.locators?.[locator] ?? null) : null
  })
  const [extraCubes, setExtraCubes] = createCell<number[]>([])
  const selectedCubes = createDerived(() => {
    const bone = currentBone()
    const index = selectedCubeIndex()
    if (!bone || index === null) return []
    return [index, ...extraCubes()].flatMap(index =>
      bone.cubes[index] ? [{ bone, index, cube: bone.cubes[index]! }] : []
    )
  })
  const context: ModelElementCommandContext = {
    activeGeometry: createDerived(() => document().geometries[0] ?? null),
    currentBone,
    currentLocator,
    selectedCubes,
    selectedLocatorName,
    applyOutlinerSelection: ({ name }) => setSelectedLocatorName(name),
    lockedElements,
    setLockedElements,
    animationDocument,
    setAnimateStatus,
    mutate: action => action(),
    isElementLocked: () => false,
    emitState: vi.fn(),
    applyAnimationDocument: (next, commit) => commit(next),
    renameOutlinerKeys: (_, to) => setSelectedBoneName(to),
    locatorPatch: () => null,
    cubePatch: () => null,
    bonePatch: () => null
  }
  return {
    document,
    setDocument,
    setSelectedCubeIndex,
    selectedLocatorName,
    setSelectedLocatorName,
    setExtraCubes,
    context
  }
}

describe('useModelElementCommands', () => {
  it('keeps unsupported bounds when a replacement is invalid', async () => {
    const { document, setDocument, context } = createContext()
    setDocument(
      parseGeometryDocument({
        'minecraft:geometry': [{ description: { visible_bounds_width: 'opaque' }, bones: [] }]
      })!
    )
    await whenSettled()
    const commands = useModelElementCommands(context)
    const before = serializeGeometryDocument(document())
    commands.updateVisibleBounds('visible_bounds_width', 'invalid')
    expect(serializeGeometryDocument(document())).toBe(before)
    commands.updateVisibleBounds('visible_bounds_width', '')
    expect(serializeGeometryDocument(document())).not.toContain('visible_bounds_width')
  })

  it.each([
    { offset: [5, null, 7], axis: 1, value: '6' },
    { offset: [5, 6], axis: 2, value: '7' }
  ])(
    'retains the other bounds coordinates when repairing $offset',
    async ({ offset, axis, value }) => {
      const { document, setDocument, context } = createContext()
      setDocument(
        parseGeometryDocument({
          'minecraft:geometry': [{ description: { visible_bounds_offset: offset }, bones: [] }]
        })!
      )
      await whenSettled()
      useModelElementCommands(context).updateVisibleBoundsOffsetAxis(axis, value)
      const [saved] = JSON.parse(serializeGeometryDocument(document()))['minecraft:geometry']
      expect(saved.description.visible_bounds_offset).toEqual([5, 6, 7])
    }
  )

  it('keeps the selection used by structure commands after renaming a bone', async () => {
    const { document, context } = createContext()
    const geometry = document().geometries[0]!
    const [model, writeModel] = createCell<GeometryDocument | null>(document())
    const selection = useModelSelectionState({
      document: model,
      restored: restoreModelView({}),
      sidePanel: () => 'none',
      isElementLocked: () => false,
      emitState: vi.fn(),
      getPreview: () => null,
      persistModelViewState: vi.fn()
    })
    selection.selectBone(geometry.bones[0]!)
    await whenSettled()
    const commands = useModelElementCommands({ ...context, ...selection })
    commands.renameBone('torso')
    writeModel({ ...document() })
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
    writeModel({ ...document() })
    await whenSettled()
    expect(selection.selectedCubes().map(entry => entry.index)).toEqual([1, 0])
  })

  it('terminates inspector reparenting when the file already has a parent cycle', () => {
    const { document, context } = createContext()
    let reads = 0
    const bones = document().geometries[0]!.bones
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

    expect(document().geometries[0]!.bones[0]!.cubes[0]!.size).toEqual([1, 4, 1])
  })

  it('renames locators without losing their selected element', async () => {
    const { document, setSelectedCubeIndex, selectedLocatorName, setSelectedLocatorName, context } =
      createContext()
    setSelectedLocatorName('hand')
    setSelectedCubeIndex(null)
    await whenSettled()
    const { renameLocator } = useModelElementCommands(context)

    renameLocator('main_hand')
    await whenSettled()

    expect(selectedLocatorName()).toBe('main_hand')
    expect(document().geometries[0]!.bones[0]!.locators).toHaveProperty('main_hand')
    expect(document().geometries[0]!.bones[0]!.locators).not.toHaveProperty('hand')
  })

  it('applies cube edits to every selected cube', async () => {
    const { document, setExtraCubes, context } = createContext()
    setExtraCubes([1])
    await whenSettled()
    const { updateCubeVector, updateCubeInflate } = useModelElementCommands(context)

    updateCubeVector('origin', 1, '3')
    updateCubeInflate('0.5')

    const cubes = document().geometries[0]!.bones[0]!.cubes
    expect(cubes.map(cube => cube.origin[1])).toEqual([3, 3])
    expect(cubes.map(cube => cube.inflate)).toEqual([0.5, 0.5])
  })

  it('centers cube and bone pivots', async () => {
    const { document, setExtraCubes, context } = createContext()
    setExtraCubes([1])
    await whenSettled()
    const { centerCubePivot, centerBonePivot } = useModelElementCommands(context)

    centerCubePivot()
    const bone = document().geometries[0]!.bones[0]!
    expect(bone.cubes.map(cube => cube.pivot)).toEqual([
      [0.5, 0.5, 0.5],
      [5, 1, 1]
    ])

    centerBonePivot()
    expect(bone.pivot).toEqual([3, 1, 1])
  })

  it('keeps untouched pivot axes where the cube turns: its center, not its bone pivot', async () => {
    const { document, setExtraCubes, context } = createContext()
    const bone = document().geometries[0]!.bones[0]!
    setGeometryField(bone, 'pivot', [0, 7, 9])
    setExtraCubes([1])
    setGeometryField(bone.cubes[1]!, 'pivot', [2, 3, 4])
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
    expect(document().geometries[0]!.bones[0]!.cubes[0]!.pivot).toEqual([1, 0.5, 0.5])
  })
})

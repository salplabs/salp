import { whenSettled } from '~/runtime/settled'
import {
  createMemo as createDerived,
  createSignal as createCell,
  type Accessor
} from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import { compileBedrockGeometry, type BedrockGeometry } from '@salplabs/model-viewer/core'
import {
  serializeGeometryDocument,
  type GeometryDocument,
  type EditableGeometry,
  type EditableBone,
  copyModelElements,
  pasteModelElements,
  type ModelClipboardPayload,
  type ModelElementRef
} from '@salplabs/editor-model'
import { useModelSelectionState } from './runtime/useModelSelectionState'
import { useModelStructureCommands } from './runtime/useModelStructureCommands'

function createContext() {
  const [document] = createCell<GeometryDocument | null>({
    formatVersion: '1.21.0',
    legacy: false,
    extras: {},
    geometries: [
      {
        description: { identifier: 'geometry.test', texture_width: 16, texture_height: 16 },
        bones: [
          {
            name: 'root',
            pivot: [0, 0, 0],
            cubes: [{ origin: [4, 0, 0], size: [2, 2, 2], rotation: [0, 0, 90], uv: [0, 0] }]
          },
          {
            name: 'child',
            parent: 'root',
            cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }],
            locators: { tip: { offset: [0, 1, 0] } }
          },
          { name: 'unrelated', cubes: [] }
        ]
      } as EditableGeometry
    ]
  })
  const selection = useModelSelectionState({
    document,
    storedModelView: {},
    sidePanel: () => 'none',
    isElementLocked: () => false,
    emitState: vi.fn(),
    writeSessionModelView: vi.fn(),
    getViewPersistExtras: () => ({
      texturePath: null,
      uvPxPerTexel: 4,
      layout: { open: {}, collapsed: {}, sizes: {}, activeMobileTab: null },
      selectedAnimation: null,
      animateTime: 0
    }),
    getPreview: () => null
  })
  const [refs, setRefs] = createCell<ModelElementRef[]>([{ kind: 'bone', bone: 'root' }])
  const [locked, setLocked] = createCell<ModelElementRef | null>(null)
  let clipboard: ModelClipboardPayload | null = null
  const context = {
    activeGeometry: createDerived(() => document()!.geometries[0]!),
    boneByName: selection.boneByName,
    boneSubtree: selection.boneSubtree,
    selectionRefs: () => refs(),
    selectionLocked: (entries: readonly ModelElementRef[] = refs()) =>
      entries.some(entry => JSON.stringify(entry) === JSON.stringify(locked())),
    copySelection: vi.fn(() => {
      clipboard = copyModelElements(document()!.geometries[0]!, refs())
      return clipboard !== null
    }),
    deleteSelection: vi.fn(),
    deleteBones: vi.fn((names: string[]) => {
      const geometry = document()!.geometries[0]!
      geometry.bones = geometry.bones.filter(bone => !names.includes(bone.name))
    }),
    uniqueBoneName: () => 'group',
    mutate: vi.fn((action: () => void) => action()),
    revealBone: vi.fn(),
    setBoneExpanded: vi.fn(),
    selectBone: vi.fn<(bone: EditableBone) => void>()
  }
  return { document, setRefs, setLocked, context, clipboard: () => clipboard }
}

function compiled(document: Accessor<GeometryDocument | null>) {
  const schema = JSON.parse(serializeGeometryDocument(document()!)) as {
    'minecraft:geometry': BedrockGeometry[]
  }
  return compileBedrockGeometry(schema['minecraft:geometry'][0]!)
}

describe('useModelStructureCommands', () => {
  it('cuts and pastes the entire subtree without leaving duplicate children', () => {
    const { document, context, clipboard } = createContext()
    expect(useModelStructureCommands(context).cutSelection()).toBe(true)
    expect(context.deleteBones).toHaveBeenCalledWith(['root', 'child'])
    expect(document()!.geometries[0]!.bones.map(bone => bone.name)).toEqual(['unrelated'])

    pasteModelElements(document()!.geometries[0]!, clipboard()!, null)
    const bones = document()!.geometries[0]!.bones
    expect(bones.map(bone => bone.name)).toEqual(['unrelated', 'root', 'child'])
    expect(bones[2]!.parent).toBe('root')
    expect(bones[2]!.locators).toHaveProperty('tip')
  })

  it.each<ModelElementRef>([
    { kind: 'bone', bone: 'child' },
    { kind: 'cube', bone: 'child', index: 0 },
    { kind: 'locator', bone: 'child', name: 'tip' }
  ])('refuses to cut a subtree containing a locked $kind', async element => {
    const { document, setLocked, context, clipboard } = createContext()
    setLocked(element)
    await whenSettled()
    const before = serializeGeometryDocument(document()!)
    expect(useModelStructureCommands(context).cutSelection()).toBe(false)
    expect(serializeGeometryDocument(document()!)).toBe(before)
    expect(clipboard()).toBeNull()
    expect(context.copySelection).not.toHaveBeenCalled()
    expect(context.deleteBones).not.toHaveBeenCalled()
  })

  it('continues to delete the selected element when cutting a cube', async () => {
    const { setRefs, context } = createContext()
    setRefs([{ kind: 'cube', bone: 'root', index: 0 }])
    await whenSettled()
    expect(useModelStructureCommands(context).cutSelection()).toBe(true)
    expect(context.deleteSelection).toHaveBeenCalledOnce()
    expect(context.deleteBones).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'preserves rotated cube geometry when grouping (bone pivot: %s)',
    async hasPivot => {
      const { document, setRefs, context } = createContext()
      const geometry = document()!.geometries[0]!
      geometry.bones = [geometry.bones[0]!]
      const bone = geometry.bones[0]!
      if (!hasPivot) delete bone.pivot
      bone.inflate = 0.5
      bone.mirror = true
      setRefs([{ kind: 'cube', bone: 'root', index: 0 }])
      await whenSettled()
      const before = compiled(document)

      useModelStructureCommands(context).groupSelection()

      const after = compiled(document)
      expect(Array.from(after.positions)).toEqual(Array.from(before.positions))
      expect(Array.from(after.uvs)).toEqual(Array.from(before.uvs))
      expect(geometry.bones[1]!.parent).toBe('root')
      expect(context.mutate).toHaveBeenCalledOnce()
      expect(context.selectBone).toHaveBeenCalledWith(geometry.bones[1])
    }
  )

  it('keeps explicit cube pivot, inflate, and mirror overrides when grouping', async () => {
    const { document, setRefs, context } = createContext()
    const geometry = document()!.geometries[0]!
    geometry.bones = [geometry.bones[0]!]
    const bone = geometry.bones[0]!
    bone.inflate = 1
    bone.mirror = true
    const cube = bone.cubes[0]!
    cube.pivot = [2, 3, 4]
    cube.inflate = 0
    cube.mirror = false
    setRefs([{ kind: 'cube', bone: 'root', index: 0 }])
    await whenSettled()
    const before = compiled(document)
    useModelStructureCommands(context).groupSelection()
    const after = compiled(document)
    expect(Array.from(after.positions)).toEqual(Array.from(before.positions))
    expect(Array.from(after.uvs)).toEqual(Array.from(before.uvs))
    expect(cube.pivot).toEqual([2, 3, 4])
    expect(cube.inflate).toBe(0)
    expect(cube.mirror).toBe(false)
  })
})

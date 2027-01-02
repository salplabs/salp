import { setGeometryField } from '@salplabs/editor-model'
import { createMemo, createSignal } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import type { EditableBone, EditableGeometry, GeometryDocument } from '@salplabs/editor-model'
import { createGeometryCommands } from './geometryCommands'

it('selects the authored bone before the native outliner lookup publishes its new membership', () => {
  const geometry: EditableGeometry = { description: { identifier: 'qa:geometry' }, bones: [] }
  const [document, setDocument] = createSignal<GeometryDocument>(
    { formatVersion: '1.12.0', geometries: [geometry], extras: {}, legacy: false },
    { equals: false }
  )
  const activeGeometry = createMemo(() => document().geometries[0]!)
  const bones = createMemo(() => activeGeometry().bones, { equals: false })
  const boneByName = createMemo(() => new Map(bones().map(bone => [bone.name, bone])))
  const selectBone = vi.fn<(bone: EditableBone) => void>()
  const commands = createGeometryCommands({
    activeGeometry,
    boneByName,
    currentBone: () => null,
    isElementLocked: () => false,
    mutate: (edit: () => void) => {
      edit()
      setDocument(value => value)
    },
    selectBone,
    setBoneExpanded: vi.fn()
  } as unknown as Parameters<typeof createGeometryCommands>[0])
  expect(boneByName().size).toBe(0)
  commands.addBone()
  expect(geometry.bones).toHaveLength(1)
  expect(boneByName().size).toBe(0)
  expect(selectBone).toHaveBeenCalledExactlyOnceWith(geometry.bones[0])
})

it('lets the panel map a new cube before it is added', () => {
  const bone: EditableBone = { name: 'block', pivot: [0, 0, 0], cubes: [] }
  const prepareNewCube = vi.fn((cube: EditableBone['cubes'][number]) => {
    setGeometryField(cube, 'uv', {})
  })
  const commands = createGeometryCommands({
    currentBone: () => bone,
    isElementLocked: () => false,
    prepareNewCube,
    mutate: (edit: () => void) => edit(),
    selectCube: vi.fn()
  } as unknown as Parameters<typeof createGeometryCommands>[0])
  commands.addCube()
  expect(prepareNewCube).toHaveBeenCalledWith(bone.cubes[0], bone)
  expect(bone.cubes[0]!.uv).toEqual({})
})

it('refuses to paste a loose locator when there is no target bone', () => {
  const mutate = vi.fn((action: () => void) => action())
  const commands = createGeometryCommands({
    modelClipboard: () => ({ bones: [], cubes: [], locators: [['hand', [0, 0, 0]]] }),
    activeGeometry: () => ({ description: { identifier: 'geometry.empty' }, bones: [] }),
    currentBone: () => null,
    mutate
  } as unknown as Parameters<typeof createGeometryCommands>[0])
  expect(commands.pasteClipboard()).toBe(false)
  expect(mutate).not.toHaveBeenCalled()
})

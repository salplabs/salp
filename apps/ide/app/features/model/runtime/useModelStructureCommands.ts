import type { Accessor } from '@solidjs/signals'
import {
  promoteBoneField,
  promoteCubeField,
  promoteGeometryBones,
  type EditableBone,
  type EditableGeometry,
  type ModelElementRef,
  type Vec3
} from '@salplabs/editor-model'
import type { GeometryChange } from '@salplabs/model-viewer/editor'

type ModelStructureCommandContext = {
  activeGeometry: Accessor<EditableGeometry | null>
  boneByName: Accessor<Map<string, EditableBone>>
  selectionRefs: () => ModelElementRef[]
  selectionLocked: (refs?: readonly ModelElementRef[]) => boolean
  boneSubtree: (bone: EditableBone) => EditableBone[]
  copySelection: () => boolean
  deleteSelection: () => void
  deleteBones: (names: string[]) => void
  uniqueBoneName: (base: string) => string
  mutate: (action: () => void, label?: string, change?: () => GeometryChange | null) => void
  revealBone: (name: string) => void
  setBoneExpanded: (name: string, expanded: boolean) => void
  selectBone: (bone: EditableBone) => void
}

export function useModelStructureCommands(context: ModelStructureCommandContext) {
  const {
    activeGeometry,
    boneByName,
    selectionRefs,
    selectionLocked,
    boneSubtree,
    copySelection,
    deleteSelection,
    deleteBones,
    uniqueBoneName,
    mutate,
    revealBone,
    setBoneExpanded,
    selectBone
  } = context

  function cutSelection(): boolean {
    const refs = selectionRefs()
    const cutBones = new Map<string, EditableBone>()
    for (const ref of refs) {
      if (ref.kind !== 'bone') continue
      const bone = boneByName().get(ref.bone)
      if (bone)
        for (const descendant of boneSubtree(bone)) cutBones.set(descendant.name, descendant)
    }
    // Cutting a bone moves the copied subtree, including its cubes/locators.
    // Refuse the entire cut when any of those elements is locked.
    const removed: ModelElementRef[] = [...refs]
    for (const bone of cutBones.values()) {
      removed.push({ kind: 'bone', bone: bone.name })
      bone.cubes.forEach((_, index) => removed.push({ kind: 'cube', bone: bone.name, index }))
      for (const name of Object.keys(bone.locators ?? {}))
        removed.push({ kind: 'locator', bone: bone.name, name })
    }
    if (selectionLocked(removed) || !copySelection()) return false
    if (cutBones.size > 0) deleteBones([...cutBones.keys()])
    else deleteSelection()
    return true
  }

  /** Wrap the selected cubes or bones in a new bone (Blockbench "Add Group", Ctrl+G). */
  function groupSelection() {
    const geometry = activeGeometry()
    const refs = selectionRefs()
    const first = refs[0]
    if (!geometry || !first || first.kind === 'locator' || selectionLocked(refs)) return
    const name = uniqueBoneName(first.kind === 'cube' ? 'group' : `${first.bone}_group`)
    mutate(
      () => {
        promoteGeometryBones(geometry)
        const boneByNameValue1 = boneByName()
        if (first.kind === 'cube') {
          // Nest under the owning bone so inherited rotation keeps cubes in place.
          const owner = boneByNameValue1.get(first.bone)!
          const cubeRefs = refs.filter(
            (ref): ref is Extract<ModelElementRef, { kind: 'cube' }> => ref.kind === 'cube'
          )
          const moved = cubeRefs.flatMap(ref => {
            const source = boneByName().get(ref.bone)
            const cube = source?.cubes[ref.index]
            if (!source || !cube) return []
            // These fields inherit from the immediate bone, which changes below.
            // A cube without a pivot turns around its own center wherever it is.
            if (cube.inflate === undefined && source.inflate !== undefined) {
              promoteCubeField(cube, 'inflate')
              cube.inflate = source.inflate
            }
            if (cube.mirror === undefined && source.mirror !== undefined) {
              promoteCubeField(cube, 'mirror')
              cube.mirror = source.mirror
            }
            return [cube]
          })
          const min: Vec3 = [Infinity, Infinity, Infinity]
          const max: Vec3 = [-Infinity, -Infinity, -Infinity]
          for (const cube of moved) {
            for (let axis = 0; axis < 3; axis++) {
              min[axis] = Math.min(min[axis]!, cube.origin[axis]!)
              max[axis] = Math.max(max[axis]!, cube.origin[axis]! + cube.size[axis]!)
            }
          }
          const removing = new Set(moved)
          for (const bone of geometry.bones) {
            if (!bone.cubes.some(cube => removing.has(cube))) continue
            promoteBoneField(bone, 'cubes')
            bone.cubes = bone.cubes.filter(cube => !removing.has(cube))
          }
          const pivot = [0, 1, 2].map(axis =>
            Number(((min[axis]! + max[axis]!) / 2).toFixed(4))
          ) as Vec3
          const group: EditableBone = { name, parent: owner.name, pivot, cubes: moved }
          geometry.bones.splice(geometry.bones.indexOf(owner) + 1, 0, group)
        } else {
          const primary = boneByNameValue1.get(first.bone)!
          const group: EditableBone = {
            name,
            ...(primary.parent ? { parent: primary.parent } : {}),
            ...(primary.pivot ? { pivot: [...primary.pivot] as Vec3 } : {}),
            cubes: []
          }
          for (const ref of refs) {
            const bone = boneByNameValue1.get(ref.bone)
            if (!bone) continue
            promoteBoneField(bone, 'parent')
            bone.parent = name
          }
          geometry.bones.splice(geometry.bones.indexOf(primary), 0, group)
        }
      },
      'Group selection',
      () => ({ kind: 'topology' })
    )
    const group = geometry.bones.find(bone => bone.name === name)
    if (!group) return
    revealBone(name)
    setBoneExpanded(name, true)
    selectBone(group)
  }

  return { cutSelection, groupSelection }
}

import type { Accessor, Setter } from '@solidjs/signals'
import {
  type AnimationTransformChannel,
  cloneModelElement,
  copyModelElements,
  createDefaultBone,
  createDefaultCube,
  createDefaultLocator,
  type EditableBone,
  type EditableCube,
  type EditableGeometry,
  pasteModelElements,
  promoteBoneField,
  promoteGeometryBones,
  removeKeyframeAt,
  uniqueElementName,
  type AnimationDocument,
  type ModelClipboardPayload,
  type ModelElementRef,
  type OutlinerElementRef
} from '@salplabs/editor-model'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import type { SelectedCube } from './useModelSelectionState'
import { useModelStructureCommands } from './useModelStructureCommands'

type Context = {
  boneSubtree: (bone: EditableBone) => EditableBone[]
  boneByName: Accessor<Map<string, EditableBone>>
  currentBone: Accessor<EditableBone | null>
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  /** Fit a new cube's UVs to the model, such as mapping it as a block does. */
  prepareNewCube?: (cube: EditableCube, bone: EditableBone) => void
  mutate: (action: () => void, label?: string, change?: () => GeometryChange | null) => void
  activeGeometry: Accessor<EditableGeometry | null>
  setBoneExpanded: (name: string, expanded: boolean) => void
  selectBone: (bone: EditableBone) => void
  selectCube: (bone: EditableBone, index: number) => void
  bones: Accessor<EditableBone[]>
  selectLocator: (bone: EditableBone, name: string) => void
  selectedLocatorName: Accessor<string | null>
  selectedCubeIndex: Accessor<number | null>
  selectedCubes: Accessor<SelectedCube[]>
  selectedBoneRoots: () => EditableBone[]
  revealBone: (name: string) => void
  setOutlinerSelection: (refs: readonly ModelElementRef[], primary: ModelElementRef | null) => void
  modelClipboard: Accessor<ModelClipboardPayload | null>
  setModelClipboard: Setter<ModelClipboardPayload | null>
  setAnimateStatus: Setter<string | null>
  emitState: () => void
  hiddenBones: Accessor<Record<string, boolean>>
  setHiddenBones: Setter<Record<string, boolean>>
  expandedBones: Accessor<Record<string, boolean>>
  setExpandedBones: Setter<Record<string, boolean>>
  clearSelection: () => void
  sidePanel: Accessor<'none' | 'texture' | 'animate'>
  selectedAnimationMarker: Accessor<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  onAnimateRemoveMarker: (marker: {
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  }) => void
  animationDocument: Accessor<AnimationDocument | null>
  selectedAnimation: Accessor<string | null>
  selectedBoneName: Accessor<string | null>
  selectedKeyframeTime: Accessor<number | null>
  applyAnimationDocument: (next: AnimationDocument) => void
  clearSelectedKeyframe: () => void
}
export function createGeometryCommands(bindings: Context) {
  function uniqueBoneName(base: string) {
    return uniqueElementName(base, name => bindings.boneByName().has(name))
  }

  /** Add a bone at the root, or as a child of the selected bone. */
  function addBone(asChild = false) {
    const parent = asChild ? bindings.currentBone() : null
    if (parent && bindings.isElementLocked(parent.name)) return
    let created: EditableBone | null = null
    bindings.mutate(
      () => {
        const geometry = bindings.activeGeometry()
        if (!geometry) return
        promoteGeometryBones(geometry)
        const bone = createDefaultBone(geometry.bones.length)
        bone.name = uniqueBoneName(bone.name)
        if (parent) {
          bone.parent = parent.name
          if (parent.pivot) bone.pivot = [...parent.pivot]
        }
        geometry.bones.push(bone)
        created = bone
      },
      'Add bone',
      () => ({ kind: 'topology' })
    )
    if (!created) return
    if (parent) bindings.setBoneExpanded(parent.name, true)
    bindings.selectBone(created)
  }

  function addCube() {
    const bone = bindings.currentBone()
    if (!bone || bindings.isElementLocked(bone.name)) return
    bindings.mutate(
      () => {
        promoteBoneField(bone, 'cubes')
        const cube = createDefaultCube()
        // Start at the bone pivot so new cubes appear where the user is working.
        if (bone.pivot) cube.origin = [bone.pivot[0] - 0.5, bone.pivot[1], bone.pivot[2] - 0.5]
        bindings.prepareNewCube?.(cube, bone)
        bone.cubes.push(cube)
      },
      'Add cube',
      () => ({ kind: 'topology' })
    )
    bindings.selectCube(bone, bone.cubes.length - 1)
  }

  function addLocator() {
    const bone = bindings.currentBone()
    if (!bone || bindings.isElementLocked(bone.name)) return
    let created: string | null = null
    bindings.mutate(
      () => {
        promoteBoneField(bone, 'locators')
        const locators = (bone.locators ??= {})
        const name = uniqueElementName(`locator${Object.keys(locators).length + 1}`, candidate =>
          bindings.bones().some(entry => entry.locators?.[candidate] !== undefined)
        )
        const locator = createDefaultLocator()
        if (bone.pivot) locator.offset = [...bone.pivot]
        locators[name] = locator
        created = name
      },
      'Add locator',
      locatorPatchFor(bone.name, () => created)
    )
    if (created) bindings.selectLocator(bone, created)
  }

  function locatorPatchFor(bone: string, name: () => string | null) {
    return (): GeometryChange | null => {
      const locator = name()
      return locator ? { kind: 'locator', bone, locator } : null
    }
  }

  /** Outliner/clipboard references for the current selection. */
  function selectionRefs(): ModelElementRef[] {
    const bone = bindings.currentBone()
    if (!bone) return []
    const selectedLocatorNameValue1 = bindings.selectedLocatorName()
    if (selectedLocatorNameValue1 !== null)
      return [{ kind: 'locator', bone: bone.name, name: selectedLocatorNameValue1 }]
    if (bindings.selectedCubeIndex() !== null)
      return bindings
        .selectedCubes()
        .map(entry => ({ kind: 'cube', bone: entry.bone.name, index: entry.index }))
    return bindings.selectedBoneRoots().map(entry => ({ kind: 'bone', bone: entry.name }))
  }

  function hasAmbiguousBones(refs: readonly ModelElementRef[]) {
    if (bindings.boneByName().size === bindings.bones().length) return false
    // A row can already be selected before the outliner rejects an ambiguous drop.
    const selected = new Set(refs.map(ref => ref.bone))
    const seen = new Set<string>()
    for (const { name } of bindings.bones()) {
      if (!selected.has(name)) continue
      if (seen.has(name)) return true
      seen.add(name)
    }
    return false
  }

  function selectionLocked(refs: readonly ModelElementRef[] = selectionRefs()) {
    return (
      hasAmbiguousBones(refs) ||
      refs.some(ref =>
        ref.kind === 'cube'
          ? bindings.isElementLocked(ref.bone, ref.index)
          : ref.kind === 'locator'
            ? bindings.isElementLocked(ref.bone, null, ref.name)
            : bindings.isElementLocked(ref.bone)
      )
    )
  }

  /** Select freshly inserted elements (paste, duplicate, group). */
  function selectInserted(inserted: {
    bones: string[]
    cubes: Array<{ bone: string; index: number }>
    locators: Array<{ bone: string; name: string }>
  }) {
    const refs: OutlinerElementRef[] =
      inserted.bones.length > 0
        ? inserted.bones.map(name => ({ kind: 'bone', bone: name }))
        : inserted.cubes.length > 0
          ? inserted.cubes.map(cube => ({ kind: 'cube', bone: cube.bone, index: cube.index }))
          : inserted.locators.map(locator => ({
              kind: 'locator',
              bone: locator.bone,
              name: locator.name
            }))
    if (refs.length === 0) return
    for (const ref of refs) bindings.revealBone(ref.bone)
    bindings.setOutlinerSelection(refs, refs.at(-1) ?? null)
  }

  function copySelection(): boolean {
    const geometry = bindings.activeGeometry()
    if (!geometry) return false
    const payload = copyModelElements(geometry, selectionRefs())
    if (!payload) return false
    bindings.setModelClipboard(payload)
    bindings.setAnimateStatus(null)
    bindings.emitState()
    return true
  }

  function pasteClipboard(): boolean {
    const payload = bindings.modelClipboard()
    const geometry = bindings.activeGeometry()
    if (!payload || !geometry) return false
    const target = bindings.currentBone()
    if (target && bindings.isElementLocked(target.name)) return false
    if (!payload.bones.length && (!target?.name || !geometry.bones.includes(target))) return false
    let inserted: ReturnType<typeof pasteModelElements> | null = null
    bindings.mutate(
      () => {
        inserted = pasteModelElements(geometry, payload, target?.name ?? null)
      },
      'Paste',
      () => ({ kind: 'topology' })
    )
    if (inserted) selectInserted(inserted)
    return inserted !== null
  }

  /** Duplicate the selection in place (Blockbench style) and select the copies. */
  function duplicateSelection() {
    const geometry = bindings.activeGeometry()
    const refs = selectionRefs()
    if (!geometry || refs.length === 0 || selectionLocked(refs)) return
    const first = refs[0]!
    if (first.kind === 'bone') {
      const payload = copyModelElements(geometry, refs)
      if (!payload) return
      let inserted: ReturnType<typeof pasteModelElements> | null = null
      // Pasting at the root keeps each copy's existing parent, i.e. a sibling.
      bindings.mutate(
        () => {
          inserted = pasteModelElements(geometry, payload, null)
        },
        'Duplicate bone',
        () => ({ kind: 'topology' })
      )
      if (inserted) selectInserted(inserted)
      return
    }
    if (first.kind === 'locator') {
      const bone = bindings.boneByName().get(first.bone)
      const source = bone?.locators?.[first.name]
      if (!bone || !source) return
      let created: string | null = null
      bindings.mutate(
        () => {
          promoteBoneField(bone, 'locators')
          const name = uniqueElementName(first.name, candidate =>
            bindings.bones().some(entry => entry.locators?.[candidate] !== undefined)
          )
          bone.locators![name] = cloneModelElement(source)
          created = name
        },
        'Duplicate locator',
        locatorPatchFor(bone.name, () => created)
      )
      if (created) bindings.selectLocator(bone, created)
      return
    }
    const inserted: Array<{ bone: string; index: number }> = []
    bindings.mutate(
      () => {
        // Insert after each source, highest index first so earlier indexes stay valid.
        const cubeRefs = refs.filter(
          (ref): ref is Extract<ModelElementRef, { kind: 'cube' }> => ref.kind === 'cube'
        )
        const byBone = new Map<string, number[]>()
        for (const ref of cubeRefs)
          byBone.set(ref.bone, [...(byBone.get(ref.bone) ?? []), ref.index])
        for (const [boneName, indexes] of byBone) {
          const bone = bindings.boneByName().get(boneName)
          if (!bone) continue
          promoteBoneField(bone, 'cubes')
          const sorted = [...indexes].sort((a, b) => b - a)
          for (const index of sorted) {
            const cube = bone.cubes[index]
            if (cube) bone.cubes.splice(index + 1, 0, cloneModelElement(cube))
          }
          // Each copy lands after its source, shifted by the copies inserted before it.
          const ascending = [...indexes].sort((a, b) => a - b)
          ascending.forEach((index, offset) =>
            inserted.push({ bone: boneName, index: index + offset + 1 })
          )
        }
      },
      refs.length > 1 ? `Duplicate ${refs.length} cubes` : 'Duplicate cube',
      () => ({ kind: 'topology' })
    )
    selectInserted({ bones: [], cubes: inserted, locators: [] })
  }

  function deleteBones(names: string[]) {
    const geometry = bindings.activeGeometry()
    if (!geometry) return
    const deleted = new Set(names.filter(name => !bindings.isElementLocked(name)))
    if (deleted.size === 0) return
    bindings.mutate(
      () => {
        promoteGeometryBones(geometry)
        // Children of a deleted bone move up to its nearest surviving ancestor so
        // their world placement keeps the same parent chain where possible.
        const parentOf = new Map(geometry.bones.map(bone => [bone.name, bone.parent]))
        const survivingParent = (name: string | undefined) => {
          let current = name
          const seen = new Set<string>()
          while (current && deleted.has(current) && !seen.has(current)) {
            seen.add(current)
            current = parentOf.get(current)
          }
          return current && !deleted.has(current) ? current : undefined
        }
        geometry.bones = geometry.bones.filter(bone => !deleted.has(bone.name))
        for (const bone of geometry.bones) {
          if (!bone.parent || !deleted.has(bone.parent)) continue
          promoteBoneField(bone, 'parent')
          const parent = survivingParent(bone.parent)
          if (parent) bone.parent = parent
          else delete bone.parent
        }
        const nextHidden = { ...bindings.hiddenBones() }
        const nextExpanded = { ...bindings.expandedBones() }
        for (const name of deleted) {
          Reflect.deleteProperty(nextHidden, name)
          Reflect.deleteProperty(nextExpanded, name)
        }
        bindings.setHiddenBones(nextHidden)
        bindings.setExpandedBones(nextExpanded)
      },
      deleted.size > 1 ? `Delete ${deleted.size} bones` : 'Delete bone',
      () => ({ kind: 'topology' })
    )
    bindings.clearSelection()
  }

  function deleteCubes(targets: Array<{ bone: string; index: number }>) {
    const editable = targets.filter(target => !bindings.isElementLocked(target.bone, target.index))
    if (editable.length === 0) return
    const primary = editable[0]!
    bindings.mutate(
      () => {
        const byBone = new Map<string, number[]>()
        for (const target of editable)
          byBone.set(target.bone, [...(byBone.get(target.bone) ?? []), target.index])
        for (const [boneName, indexes] of byBone) {
          const bone = bindings.boneByName().get(boneName)
          if (!bone) continue
          promoteBoneField(bone, 'cubes')
          for (const index of [...new Set(indexes)].sort((a, b) => b - a))
            bone.cubes.splice(index, 1)
        }
      },
      editable.length > 1 ? `Delete ${editable.length} cubes` : 'Delete cube',
      () => ({ kind: 'topology' })
    )
    // Keep working in the same bone: select its nearest remaining cube, else the bone.
    const bone = bindings.boneByName().get(primary.bone)
    if (bone && bone.cubes.length > 0)
      bindings.selectCube(bone, Math.min(primary.index, bone.cubes.length - 1))
    else if (bone) bindings.selectBone(bone)
    else bindings.clearSelection()
  }

  function deleteLocator(boneName: string, name: string) {
    const bone = bindings.boneByName().get(boneName)
    if (!bone?.locators?.[name] || bindings.isElementLocked(boneName, null, name)) return
    bindings.mutate(
      () => {
        promoteBoneField(bone, 'locators')
        Reflect.deleteProperty(bone.locators!, name)
        if (Object.keys(bone.locators!).length === 0) delete bone.locators
      },
      'Delete locator',
      () => ({ kind: 'topology' })
    )
    bindings.selectBone(bone)
  }

  function deleteSelection() {
    const selectedAnimationMarkerValue2 = bindings.selectedAnimationMarker()
    if (bindings.sidePanel() === 'animate') {
      // In Animate the selection being deleted is a keyframe, never geometry.
      if (selectedAnimationMarkerValue2) {
        bindings.onAnimateRemoveMarker(selectedAnimationMarkerValue2)
        return
      }
      const doc = bindings.animationDocument()
      const id = bindings.selectedAnimation()
      const clip = id ? doc?.animations[id] : undefined
      const bone = bindings.selectedBoneName()
      const time = bindings.selectedKeyframeTime()
      if (!doc || !id || !clip || !bone || time == null || bindings.isElementLocked(bone)) return
      bindings.applyAnimationDocument({
        ...doc,
        animations: { ...doc.animations, [id]: removeKeyframeAt(clip, time, [bone]) }
      })
      bindings.clearSelectedKeyframe()
      bindings.emitState()
      return
    }
    const refs = selectionRefs()
    const first = refs[0]
    if (!first) return
    if (hasAmbiguousBones(refs)) return
    if (first.kind === 'locator') deleteLocator(first.bone, first.name)
    else if (first.kind === 'cube')
      deleteCubes(
        refs.flatMap(ref => (ref.kind === 'cube' ? [{ bone: ref.bone, index: ref.index }] : []))
      )
    else deleteBones(refs.map(ref => ref.bone))
  }

  const { cutSelection, groupSelection } = useModelStructureCommands({
    activeGeometry: bindings.activeGeometry,
    boneByName: bindings.boneByName,
    selectionRefs,
    selectionLocked,
    boneSubtree: bindings.boneSubtree,
    copySelection,
    deleteSelection,
    deleteBones,
    uniqueBoneName,
    mutate: bindings.mutate,
    revealBone: bindings.revealBone,
    setBoneExpanded: bindings.setBoneExpanded,
    selectBone: bindings.selectBone
  })

  return {
    groupSelection,
    addBone,
    copySelection,
    pasteClipboard,
    duplicateSelection,
    deleteSelection,
    cutSelection,
    addCube,
    addLocator
  }
}

import type { Accessor, Setter } from '@solidjs/signals'
import {
  animationBoneRenameCollides,
  followCubeSize,
  promoteBoneField,
  promoteCubeField,
  promoteGeometryDescriptionField,
  promoteLocatorField,
  renameBoneInAnimationDocument,
  renameElementLockKeys,
  scaleGeometryUvs,
  wouldCreateHierarchyCycle,
  type AnimationDocument,
  type EditableBone,
  type EditableCube,
  type EditableGeometry,
  type EditableLocator,
  type Vec3
} from '@salplabs/editor-model'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import type { SelectedCube } from './useModelSelectionState'

export type ModelElementCommandContext = {
  activeGeometry: Accessor<EditableGeometry | null>
  currentBone: Accessor<EditableBone | null>
  currentLocator: Accessor<EditableLocator | null>
  /** Every selected cube (primary first); multi-cube edits apply to all of them. */
  selectedCubes: Accessor<SelectedCube[]>
  setSelectedBoneName: Setter<string | null>
  selectedLocatorName: Accessor<string | null>
  setSelectedLocatorName: Setter<string | null>
  /** Whether resizing a cube resizes the face mappings that fitted it. */
  keepUvFitted?: () => boolean
  lockedElements: Accessor<Record<string, boolean>>
  setLockedElements: Setter<Record<string, boolean>>
  animationDocument: Accessor<AnimationDocument | null>
  setAnimateStatus: Setter<string | null>
  mutate: (action: () => void, label?: string, patch?: () => GeometryChange | null) => void
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  emitState: () => void
  applyAnimationDocument: (next: AnimationDocument) => void
  renameOutlinerKeys: (from: string, to: string) => void
  locatorPatch: () => GeometryChange | null
  cubePatch: () => GeometryChange | null
  bonePatch: () => GeometryChange | null
}

function setVec3(target: Vec3 | undefined, axis: number, value: string, fallback: Vec3): Vec3 {
  const next: Vec3 = target ? ([...target] as Vec3) : ([...fallback] as Vec3)
  next[axis] = Number(value) || 0
  return next
}

export function cubeCenter(cube: EditableCube): Vec3 {
  return [0, 1, 2].map(axis =>
    Number((cube.origin[axis]! + cube.size[axis]! / 2).toFixed(4))
  ) as Vec3
}

export function useModelElementCommands(context: ModelElementCommandContext) {
  const {
    activeGeometry,
    currentBone,
    currentLocator,
    selectedCubes,
    setSelectedBoneName,
    selectedLocatorName,
    setSelectedLocatorName,
    lockedElements,
    setLockedElements,
    animationDocument,
    setAnimateStatus,
    mutate,
    isElementLocked,
    emitState,
    applyAnimationDocument,
    renameOutlinerKeys,
    locatorPatch,
    cubePatch,
    bonePatch
  } = context

  function renameLocator(value: string) {
    const bone = currentBone()
    const current = selectedLocatorName()
    if (!bone || !current || !value || value === current || bone.locators?.[value]) return
    if (isElementLocked(bone.name, null, current)) return
    mutate(() => {
      const locators = bone.locators
      if (!locators?.[current]) return
      promoteBoneField(bone, 'locators')
      locators[value] = locators[current]
      Reflect.deleteProperty(locators, current)
      setSelectedLocatorName(value)
    })
  }

  function updateLocatorVector(field: 'offset' | 'rotation', axis: number, value: string) {
    const selectedLocatorNameValue1 = selectedLocatorName()
    const currentBoneValue1 = currentBone()
    if (
      currentBoneValue1 &&
      selectedLocatorNameValue1 &&
      isElementLocked(currentBoneValue1.name, null, selectedLocatorNameValue1)
    )
      return
    mutate(
      () => {
        const locator = currentLocator()
        if (!locator) return
        promoteLocatorField(locator, field)
        const target = locator[field] ?? [0, 0, 0]
        target[axis] = Number(value) || 0
        locator[field] = target
        locator.sourceShape = 'object'
      },
      'Edit locator',
      locatorPatch
    )
  }

  function updateLocatorFlag(value: boolean) {
    const selectedLocatorNameValue2 = selectedLocatorName()
    const currentBoneValue2 = currentBone()
    if (
      currentBoneValue2 &&
      selectedLocatorNameValue2 &&
      isElementLocked(currentBoneValue2.name, null, selectedLocatorNameValue2)
    )
      return
    mutate(
      () => {
        const locator = currentLocator()
        if (!locator) return
        promoteLocatorField(locator, 'ignore_inherited_scale')
        locator.ignore_inherited_scale = value
        locator.sourceShape = 'object'
      },
      'Edit locator',
      locatorPatch
    )
  }

  /** Unlocked selected cubes; a single cube keeps the cheaper per-cube preview patch. */
  function editableCubes(): SelectedCube[] {
    return selectedCubes().filter(entry => !isElementLocked(entry.bone.name, entry.index))
  }

  function editCubes(label: string, edit: (cube: EditableCube, bone: EditableBone) => void) {
    const targets = editableCubes()
    if (targets.length === 0) return
    mutate(
      () => {
        for (const { cube, bone } of targets) edit(cube, bone)
      },
      targets.length > 1 ? `${label} (${targets.length} cubes)` : label,
      targets.length === 1 ? cubePatch : () => ({ kind: 'topology' })
    )
  }

  function updateCubeVector(
    field: 'origin' | 'size' | 'rotation' | 'pivot',
    axis: number,
    value: string
  ) {
    editCubes('Edit cube', cube => {
      promoteCubeField(cube, field)
      const fallback: Vec3 =
        field === 'size' ? [1, 1, 1] : field === 'pivot' ? cubeCenter(cube) : [0, 0, 0]
      const before = cube[field]
      cube[field] = setVec3(cube[field], axis, value, fallback)
      if (field === 'size' && before && (context.keepUvFitted?.() ?? true))
        followCubeSize(cube, before)
    })
  }

  function updateCubeInflate(value: string) {
    editCubes('Edit cube inflate', cube => {
      promoteCubeField(cube, 'inflate')
      cube.inflate = Number(value) || 0
    })
  }

  function updateCubeMirror(value: boolean) {
    editCubes('Edit cube mirror', cube => {
      promoteCubeField(cube, 'mirror')
      cube.mirror = value
    })
  }

  /** Move each selected cube's rotation pivot to its geometric center. */
  function centerCubePivot() {
    editCubes('Center cube pivot', cube => {
      promoteCubeField(cube, 'pivot')
      cube.pivot = cubeCenter(cube)
    })
  }

  /** Move the bone pivot to the center of its own cubes. */
  function centerBonePivot() {
    const bone = currentBone()
    if (!bone || bone.cubes.length === 0 || isElementLocked(bone.name)) return
    const min: Vec3 = [Infinity, Infinity, Infinity]
    const max: Vec3 = [-Infinity, -Infinity, -Infinity]
    for (const cube of bone.cubes) {
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis]!, cube.origin[axis]!)
        max[axis] = Math.max(max[axis]!, cube.origin[axis]! + cube.size[axis]!)
      }
    }
    mutate(
      () => {
        promoteBoneField(bone, 'pivot')
        bone.pivot = [0, 1, 2].map(axis =>
          Number(((min[axis]! + max[axis]!) / 2).toFixed(4))
        ) as Vec3
      },
      'Center bone pivot',
      bonePatch
    )
  }

  function updateBoneVector(field: 'pivot' | 'rotation', axis: number, value: string) {
    const currentBoneValue3 = currentBone()
    if (currentBoneValue3 && isElementLocked(currentBoneValue3.name)) return
    mutate(
      () => {
        const bone = currentBone()
        if (!bone) return
        promoteBoneField(bone, field)
        bone[field] = setVec3(bone[field], axis, value, [0, 0, 0])
      },
      'Edit bone',
      bonePatch
    )
  }

  function updateBoneInflate(value: string) {
    const currentBoneValue4 = currentBone()
    if (currentBoneValue4 && isElementLocked(currentBoneValue4.name)) return
    mutate(() => {
      const bone = currentBone()
      if (!bone) return
      promoteBoneField(bone, 'inflate')
      bone.inflate = Number(value) || 0
    }, 'Edit bone')
  }

  function updateBoneMirror(value: boolean) {
    const currentBoneValue5 = currentBone()
    if (currentBoneValue5 && isElementLocked(currentBoneValue5.name)) return
    mutate(() => {
      const bone = currentBone()
      if (!bone) return
      promoteBoneField(bone, 'mirror')
      bone.mirror = value
    }, 'Edit bone mirror')
  }

  function updateBoneBinding(raw: string) {
    const bone = currentBone()
    if (!bone || isElementLocked(bone.name)) return
    mutate(() => {
      const binding = raw.trim()
      promoteBoneField(bone, 'extras')
      const extras = { ...(bone.extras ?? {}) }
      if (binding) extras.binding = binding
      else delete extras.binding
      bone.extras = Object.keys(extras).length > 0 ? extras : undefined
    }, 'Edit bone binding')
  }

  function renameBone(value: string) {
    const bone = currentBone()
    const geometry = activeGeometry()
    if (
      !bone ||
      !geometry ||
      !value ||
      value === bone.name ||
      geometry.bones.some(entry => entry !== bone && entry.name === value)
    )
      return
    const previous = bone.name
    if (isElementLocked(previous)) return
    const animationDocumentValue6 = animationDocument()
    if (
      animationDocumentValue6 &&
      animationBoneRenameCollides(animationDocumentValue6, previous, value)
    ) {
      setAnimateStatus(
        `Cannot rename "${previous}" to "${value}": an animation channel with the destination name already exists.`
      )
      emitState()
      return
    }
    mutate(
      () => {
        promoteBoneField(bone, 'name')
        const animationDocumentValue7 = animationDocument()
        if (animationDocumentValue7) {
          applyAnimationDocument(
            renameBoneInAnimationDocument(animationDocumentValue7, previous, value)
          )
        }
        bone.name = value
        for (const entry of geometry.bones) {
          if (entry.parent === previous) {
            promoteBoneField(entry, 'parent')
            entry.parent = value
          }
        }
        setLockedElements(renameElementLockKeys(lockedElements(), previous, value))
        setSelectedBoneName(value)
        renameOutlinerKeys(previous, value)
      },
      'Rename bone',
      () => ({ kind: 'bone-hierarchy', bone: value })
    )
  }

  function updateVisibleBounds(
    field: 'visible_bounds_width' | 'visible_bounds_height',
    raw: string
  ) {
    mutate(() => {
      const geometry = activeGeometry()
      if (!geometry) return
      promoteGeometryDescriptionField(geometry, field)
      const value = raw.trim()
      if (!value) Reflect.deleteProperty(geometry.description, field)
      else {
        const parsed = Number(value)
        if (Number.isFinite(parsed)) geometry.description[field] = parsed
      }
    }, 'Edit visible bounds')
  }

  /**
   * Set the texture size the UVs are measured in. With `scaleUvs`, every UV
   * scales with it, so the same picture at a new resolution still fits.
   */
  function updateTextureSize(
    field: 'texture_width' | 'texture_height',
    raw: string,
    scaleUvs = false
  ) {
    const value = Math.round(Number(raw))
    if (!Number.isFinite(value) || value < 1) return
    mutate(
      () => {
        const geometry = activeGeometry()
        if (!geometry) return
        const before = geometry.description[field] ?? 16
        promoteGeometryDescriptionField(geometry, field)
        geometry.description[field] = value
        if (scaleUvs && before !== value)
          scaleGeometryUvs(
            geometry,
            field === 'texture_width' ? [value / before, 1] : [1, value / before]
          )
      },
      scaleUvs ? 'Edit texture size and UVs' : 'Edit texture size',
      () => ({ kind: 'topology' })
    )
  }

  function updateVisibleBoundsOffsetAxis(axis: number, raw: string) {
    mutate(() => {
      const geometry = activeGeometry()
      if (!geometry) return
      promoteGeometryDescriptionField(geometry, 'visible_bounds_offset')
      geometry.description.visible_bounds_offset = setVec3(
        geometry.description.visible_bounds_offset as Vec3 | undefined,
        axis,
        raw,
        [0, 0, 0]
      )
    }, 'Edit visible bounds offset')
  }

  function reparentBone(value: string | undefined) {
    const bone = currentBone()
    const geometry = activeGeometry()
    if (!bone || !geometry) return
    if (isElementLocked(bone.name)) return
    const parents = new Map(geometry.bones.map(entry => [entry.name, entry.parent]))
    if (wouldCreateHierarchyCycle(bone.name, value, parents)) return
    mutate(
      () => {
        promoteBoneField(bone, 'parent')
        if (value && value !== bone.name) bone.parent = value
        else delete bone.parent
      },
      'Reparent bone',
      () => ({ kind: 'bone-hierarchy', bone: bone.name })
    )
  }

  return {
    centerCubePivot,
    centerBonePivot,
    updateTextureSize,
    updateVisibleBoundsOffsetAxis,
    renameLocator,
    updateLocatorVector,
    updateLocatorFlag,
    updateCubeVector,
    updateCubeInflate,
    updateCubeMirror,
    updateBoneVector,
    updateBoneInflate,
    updateBoneMirror,
    updateBoneBinding,
    renameBone,
    updateVisibleBounds,
    reparentBone
  }
}

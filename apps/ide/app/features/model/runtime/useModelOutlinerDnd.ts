import type { Accessor } from '@solidjs/signals'
import { createSignal } from '@solidjs/signals'
import {
  promoteBoneField,
  promoteGeometryBones,
  wouldCreateHierarchyCycle,
  type EditableBone,
  type EditableGeometry,
  type EditableLocator,
  type ModelElementRef,
  type OutlinerDrag,
  type OutlinerPoint,
  type OutlinerDropHint
} from '@salplabs/editor-model'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import { uniqueBone } from './useModelSelectionState'

/** Row inset + twistie + icon before a tree row's label starts (px). */
const OUTLINER_LABEL_START = 48
const OUTLINER_DEPTH_STEP = 12

type OutlinerPending =
  | { type: 'bone'; name: string; toIndex: number; parent: string | undefined; expand?: string }
  | { type: 'cube'; fromBone: string; fromIndex: number; toBone: string; toIndex: number }
  | { type: 'locator'; fromBone: string; name: string; toBone: string; toIndex: number }

type UseModelOutlinerDndOptions = {
  bones: Accessor<EditableBone[]>
  boneByName: Accessor<ReadonlyMap<string, EditableBone>>
  activeGeometry: Accessor<EditableGeometry | null>
  applyOutlinerSelection: (lead: ModelElementRef) => void
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  boneDepth: (bone: EditableBone) => number
  setBoneExpanded: (name: string, expanded: boolean) => void
  mutate: (action: () => void, label?: string, patch?: () => GeometryChange | null) => void
}

/** Outliner drag-and-drop: reparent/reorder bones and move cubes/locators. */
export function useModelOutlinerDnd(options: UseModelOutlinerDndOptions) {
  /** Plain identity during drag — avoid reactive remounts of the dragged row. */
  let outlinerDrag: OutlinerDrag | null = null
  /** A drop records its move here; ending the drag applies it. */
  let outlinerPending: OutlinerPending | null = null
  const [outlinerDropHint, writeOutlinerDropHint] = createSignal<OutlinerDropHint | null>(null)

  function clearOutlinerDropHint() {
    writeOutlinerDropHint(null)
  }

  function setOutlinerDropHint(next: OutlinerDropHint | null) {
    const prev = outlinerDropHint()
    if (prev === next) return
    if (prev && next && prev.kind === next.kind && jsonEquals(prev, next)) return
    writeOutlinerDropHint(next)
  }

  /** Starts dragging an element; a locked one can't move, so it returns `false`. */
  function startOutlinerDrag(payload: OutlinerDrag): boolean {
    if (payload.kind === 'bone' && options.isElementLocked(payload.name)) return false
    if (payload.kind === 'cube' && options.isElementLocked(payload.bone, payload.index))
      return false
    if (payload.kind === 'locator' && options.isElementLocked(payload.bone, null, payload.name))
      return false
    outlinerDrag = payload
    outlinerPending = null
    return true
  }

  function locatorEntries(bone: EditableBone): [string, EditableLocator][] {
    return Object.entries(bone.locators ?? {})
  }

  function locatorCount(boneName: string): number {
    const bone = options.bones().find(entry => entry.name === boneName)
    return bone ? Object.keys(bone.locators ?? {}).length : 0
  }

  function applyOutlinerPending(pending: OutlinerPending) {
    if (pending.type === 'bone') {
      moveBone(pending.name, pending.toIndex, pending.parent)
      if (pending.expand) options.setBoneExpanded(pending.expand, true)
      return
    }
    if (pending.type === 'cube') {
      moveCube(pending.fromBone, pending.fromIndex, pending.toBone, pending.toIndex)
      return
    }
    moveLocator(pending.fromBone, pending.name, pending.toBone, pending.toIndex)
  }

  function onOutlinerDragEnd() {
    const pending = outlinerPending
    outlinerPending = null
    outlinerDrag = null
    clearOutlinerDropHint()
    if (pending) applyOutlinerPending(pending)
  }

  function edgeFromPoint(point: OutlinerPoint): 'before' | 'after' {
    const rect = point.el.getBoundingClientRect()
    return point.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
  }

  const parents = { get: (name: string) => options.boneByName().get(name)?.parent }

  /** Sibling (same indent as target) vs child (deeper) from cursor X vs the target row indent. */
  function resolveBoneDropHint(
    point: OutlinerPoint,
    boneIndex: number,
    target: EditableBone
  ): OutlinerDropHint {
    const depth = options.boneDepth(target)
    const rect = point.el.getBoundingClientRect()
    // Past the twistie and icon into the label — treat as nesting under this bone.
    const childThreshold = rect.left + depth * OUTLINER_DEPTH_STEP + OUTLINER_LABEL_START
    const dragName = outlinerDrag?.kind === 'bone' ? outlinerDrag.name : null
    const canNest = Boolean(dragName && !wouldCreateHierarchyCycle(dragName, target.name, parents))
    const asChild = canNest && point.clientX >= childThreshold
    if (asChild) {
      // Nesting shows under the parent row at child indent.
      return {
        kind: 'bone',
        index: boneIndex,
        edge: 'after',
        parent: target.name,
        depth: Math.min(depth + 1, 8)
      }
    }
    return {
      kind: 'bone',
      index: boneIndex,
      edge: edgeFromPoint(point),
      parent: target.parent,
      depth
    }
  }

  function onBoneDragOver(point: OutlinerPoint, boneIndex: number, boneName: string) {
    if (!outlinerDrag) return
    if (outlinerDrag.kind === 'cube' || outlinerDrag.kind === 'locator') {
      // Hovering a bone row while dragging a cube/locator: append into that bone.
      setOutlinerDropHint({ kind: 'bone-append', bone: boneName })
      return
    }
    if (outlinerDrag.name === boneName) {
      clearOutlinerDropHint()
      return
    }
    const target = options.bones()[boneIndex]
    if (!target) {
      clearOutlinerDropHint()
      return
    }
    setOutlinerDropHint(resolveBoneDropHint(point, boneIndex, target))
  }

  function onCubeDragOver(point: OutlinerPoint, boneName: string, cubeIndex: number) {
    if (!outlinerDrag || outlinerDrag.kind !== 'cube') {
      clearOutlinerDropHint()
      return
    }
    if (outlinerDrag.bone === boneName && outlinerDrag.index === cubeIndex) {
      clearOutlinerDropHint()
      return
    }
    setOutlinerDropHint({
      kind: 'cube',
      bone: boneName,
      index: cubeIndex,
      edge: edgeFromPoint(point)
    })
  }

  function onLocatorDragOver(point: OutlinerPoint, boneName: string, locatorIndex: number) {
    if (!outlinerDrag || outlinerDrag.kind !== 'locator') {
      clearOutlinerDropHint()
      return
    }
    const bone = options.bones().find(entry => entry.name === boneName)
    const entries = bone ? locatorEntries(bone) : []
    if (outlinerDrag.bone === boneName && entries[locatorIndex]?.[0] === outlinerDrag.name) {
      clearOutlinerDropHint()
      return
    }
    setOutlinerDropHint({
      kind: 'locator',
      bone: boneName,
      index: locatorIndex,
      edge: edgeFromPoint(point)
    })
  }

  function moveBone(fromName: string, toIndex: number, siblingParent: string | undefined) {
    const geometry = options.activeGeometry()
    if (!geometry) return
    if (
      options.isElementLocked(fromName) ||
      (siblingParent && options.isElementLocked(siblingParent))
    )
      return
    const current = uniqueBone(geometry.bones, fromName)
    if (!current || (siblingParent && !uniqueBone(geometry.bones, siblingParent))) return
    const from = geometry.bones.indexOf(current)
    let insert = toIndex
    if (from < insert) insert -= 1
    const parentUnchanged = (current.parent ?? undefined) === siblingParent
    if (insert === from && parentUnchanged) return
    if (wouldCreateHierarchyCycle(fromName, siblingParent, parents)) return
    options.mutate(
      () => {
        promoteGeometryBones(geometry)
        const [bone] = geometry.bones.splice(from, 1)
        if (!bone) return
        geometry.bones.splice(Math.max(0, Math.min(insert, geometry.bones.length)), 0, bone)
        if (!parentUnchanged) promoteBoneField(bone, 'parent')
        if (siblingParent) bone.parent = siblingParent
        else delete bone.parent
        options.applyOutlinerSelection({ kind: 'bone', bone: bone.name })
      },
      parentUnchanged ? 'Reorder bone' : 'Reparent bone',
      () => null
    )
  }

  function moveCube(fromBone: string, fromIndex: number, toBone: string, toIndex: number) {
    const geometry = options.activeGeometry()
    if (!geometry) return
    if (options.isElementLocked(fromBone, fromIndex) || options.isElementLocked(toBone)) return
    const source = uniqueBone(geometry.bones, fromBone)
    const target = uniqueBone(geometry.bones, toBone)
    if (!source || !target || fromIndex < 0 || fromIndex >= source.cubes.length) return
    let insert = toIndex
    if (fromBone === toBone && fromIndex < insert) insert -= 1
    if (fromBone === toBone && insert === fromIndex) return
    options.mutate(
      () => {
        promoteBoneField(source, 'cubes')
        if (target !== source) promoteBoneField(target, 'cubes')
        const [cube] = source.cubes.splice(fromIndex, 1)
        if (!cube) return
        const index = Math.max(0, Math.min(insert, target.cubes.length))
        target.cubes.splice(index, 0, cube)
        options.applyOutlinerSelection({ kind: 'cube', bone: toBone, index })
        options.setBoneExpanded(toBone, true)
      },
      fromBone === toBone ? 'Reorder cube' : 'Move cube',
      () => null
    )
  }

  function moveLocator(fromBone: string, name: string, toBone: string, toIndex: number) {
    const geometry = options.activeGeometry()
    if (!geometry) return
    if (options.isElementLocked(fromBone, null, name) || options.isElementLocked(toBone)) return
    const source = uniqueBone(geometry.bones, fromBone)
    const target = uniqueBone(geometry.bones, toBone)
    if (!source?.locators?.[name] || !target) return
    if (fromBone !== toBone && target.locators && Object.hasOwn(target.locators, name)) return
    const fromNames = Object.keys(source.locators)
    const fromIndex = fromNames.indexOf(name)
    if (fromIndex < 0) return
    let insert = toIndex
    if (fromBone === toBone && fromIndex < insert) insert -= 1
    if (fromBone === toBone && insert === fromIndex) return
    options.mutate(
      () => {
        promoteBoneField(source, 'locators')
        if (target !== source) promoteBoneField(target, 'locators')
        const remaining = locatorEntries(source)
        const [moved] = remaining.splice(fromIndex, 1)
        if (!moved) return
        const destination = source === target ? remaining : locatorEntries(target)
        destination.splice(Math.max(0, insert), 0, moved)
        if (source !== target) {
          if (remaining.length) source.locators = Object.fromEntries(remaining)
          else delete source.locators
        }
        target.locators = Object.fromEntries(destination)
        options.applyOutlinerSelection({ kind: 'locator', bone: toBone, name })
        options.setBoneExpanded(toBone, true)
      },
      fromBone === toBone ? 'Reorder locator' : 'Move locator',
      () => null
    )
  }

  function onBoneDrop(point: OutlinerPoint, boneIndex: number, boneName: string) {
    const drag = outlinerDrag
    const hint = outlinerDropHint()
    clearOutlinerDropHint()
    if (!drag) return
    const bonesValue1 = options.bones()
    if (drag.kind === 'bone') {
      const target = bonesValue1[boneIndex]
      const resolved =
        hint?.kind === 'bone' && hint.index === boneIndex
          ? hint
          : target
            ? resolveBoneDropHint(point, boneIndex, target)
            : null
      if (!resolved || resolved.kind !== 'bone') return
      const nesting = Boolean(resolved.parent && resolved.parent === boneName)
      const toIndex = nesting || resolved.edge === 'after' ? boneIndex + 1 : boneIndex
      outlinerPending = {
        type: 'bone',
        name: drag.name,
        toIndex,
        parent: resolved.parent,
        ...(nesting ? { expand: boneName } : {})
      }
      return
    }
    if (drag.kind === 'cube') {
      const toIndex =
        hint?.kind === 'cube' && hint.bone === boneName
          ? hint.edge === 'before'
            ? hint.index
            : hint.index + 1
          : (bonesValue1.find(bone => bone.name === boneName)?.cubes.length ?? 0)
      outlinerPending = {
        type: 'cube',
        fromBone: drag.bone,
        fromIndex: drag.index,
        toBone: boneName,
        toIndex
      }
      return
    }
    const toIndex =
      hint?.kind === 'locator' && hint.bone === boneName
        ? hint.edge === 'before'
          ? hint.index
          : hint.index + 1
        : locatorCount(boneName)
    outlinerPending = {
      type: 'locator',
      fromBone: drag.bone,
      name: drag.name,
      toBone: boneName,
      toIndex
    }
  }

  function onCubeDrop(point: OutlinerPoint, boneName: string, cubeIndex: number) {
    const drag = outlinerDrag
    const hint = outlinerDropHint()
    clearOutlinerDropHint()
    if (!drag || drag.kind !== 'cube') return
    const edge = hint?.kind === 'cube' && hint.bone === boneName ? hint.edge : edgeFromPoint(point)
    const toIndex = edge === 'before' ? cubeIndex : cubeIndex + 1
    outlinerPending = {
      type: 'cube',
      fromBone: drag.bone,
      fromIndex: drag.index,
      toBone: boneName,
      toIndex
    }
  }

  function onLocatorDrop(point: OutlinerPoint, boneName: string, locatorIndex: number) {
    const drag = outlinerDrag
    const hint = outlinerDropHint()
    clearOutlinerDropHint()
    if (!drag || drag.kind !== 'locator') return
    const edge =
      hint?.kind === 'locator' && hint.bone === boneName ? hint.edge : edgeFromPoint(point)
    const toIndex = edge === 'before' ? locatorIndex : locatorIndex + 1
    outlinerPending = {
      type: 'locator',
      fromBone: drag.bone,
      name: drag.name,
      toBone: boneName,
      toIndex
    }
  }

  return {
    outlinerDropHint,
    clearOutlinerDropHint,
    startOutlinerDrag,
    onOutlinerDragEnd,
    onBoneDragOver,
    onBoneDrop,
    onCubeDragOver,
    onCubeDrop,
    onLocatorDragOver,
    onLocatorDrop,
    moveBone,
    moveLocator
  }
}

import type { EditableBone, GeometryDocument } from './geometryEditor'

export type OutlinerDrag =
  | { kind: 'bone'; name: string }
  | { kind: 'cube'; bone: string; index: number }
  | { kind: 'locator'; bone: string; name: string }

export type OutlinerDropHint =
  | {
      kind: 'bone'
      index: number
      edge: 'before' | 'after'
      parent: string | undefined
      depth: number
    }
  | { kind: 'cube'; bone: string; index: number; edge: 'before' | 'after' }
  | { kind: 'locator'; bone: string; index: number; edge: 'before' | 'after' }
  | { kind: 'bone-append'; bone: string }

export type OutlinerElementRef =
  | { kind: 'bone'; bone: string }
  | { kind: 'cube'; bone: string; index: number }
  | { kind: 'locator'; bone: string; name: string }

/** Where a drag's pointer is, and the outliner row under it. */
export type OutlinerPoint = { clientX: number; clientY: number; el: HTMLElement }

type ModelOutlinerTreeActions = {
  switchSeedGeometry: (value: string) => void
  selectGeometry: (value: number) => void
  setSelection: (refs: OutlinerElementRef[], primary: OutlinerElementRef | null) => void
  /** Starts dragging an element; returns `false` when it's locked. */
  startOutlinerDrag: (payload: OutlinerDrag) => boolean
  clearOutlinerDropHint: () => void
  /** Applies the move a drop recorded, if any, and clears the drag. */
  onOutlinerDragEnd: () => void
  onBoneDragOver: (point: OutlinerPoint, boneIndex: number, boneName: string) => void
  onBoneDrop: (point: OutlinerPoint, boneIndex: number, boneName: string) => void
  onCubeDragOver: (point: OutlinerPoint, boneName: string, cubeIndex: number) => void
  onCubeDrop: (point: OutlinerPoint, boneName: string, cubeIndex: number) => void
  onLocatorDragOver: (point: OutlinerPoint, boneName: string, locatorIndex: number) => void
  onLocatorDrop: (point: OutlinerPoint, boneName: string, locatorIndex: number) => void
  toggleBoneExpanded: (name: string) => void
  setBoneExpanded: (name: string, expanded: boolean) => void
  setAllBonesExpanded: (expanded: boolean) => void
  isBoneVisible: (name: string) => boolean
  toggleBoneVisibility: (name: string) => void
  showAllBones: () => void
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  toggleElementLock: (bone: string, cube?: number | null, locator?: string | null) => void
  rename: (ref: OutlinerElementRef, name: string) => void
  addBone: (asChild: boolean) => void
  addCube: () => void
  addLocator: () => void
  duplicate: () => void
  copy: () => void
  cut: () => void
  paste: () => void
  deleteSelection: () => void
  groupSelection: () => void
  focusSelection: () => void
}

export type ModelOutlinerTreeModel = {
  document: GeometryDocument
  seedGroupedGeometries: Array<{ geometryId: string }>
  selectedSeedGeometryId: string | null
  selectedGeometryIndex: number
  bones: EditableBone[]
  /** Expanded bone names (drives row visibility). */
  expandedBones: Readonly<Record<string, boolean>>
  selectedBoneName: string | null
  selectedBoneGroup: string[]
  /** Every selected cube, primary first. */
  selectedCubes: Array<{ bone: string; index: number }>
  selectedLocatorName: string | null
  outlinerDropHint: OutlinerDropHint | null
  canPaste: boolean
  actions: ModelOutlinerTreeActions
}

export type OutlinerRow =
  | {
      kind: 'bone'
      key: string
      bone: EditableBone
      /** Position in `geometry.bones`; drag-and-drop inserts relative to it. */
      boneIndex: number
      depth: number
      hasChildren: boolean
      expanded: boolean
    }
  | {
      kind: 'cube'
      key: string
      bone: EditableBone
      cubeIndex: number
      depth: number
    }
  | {
      kind: 'locator'
      key: string
      bone: EditableBone
      name: string
      locatorIndex: number
      depth: number
    }

type OutlinerRowOptions = {
  isExpanded: (bone: string) => boolean
  /** Case-insensitive name filter; matching rows keep their ancestors visible. */
  filter?: string
}

/**
 * Flatten the bone hierarchy into visible outliner rows in tree (depth-first)
 * order. Runs in O(bones + cubes + locators); bones whose parent is missing or
 * that sit in a parent cycle are shown as roots so nothing becomes unreachable.
 */
export function buildOutlinerRows(
  bones: readonly EditableBone[],
  options: OutlinerRowOptions
): OutlinerRow[] {
  const names = new Set(bones.map(bone => bone.name))
  const children = new Map<string, number[]>()
  const roots: number[] = []
  bones.forEach((bone, index) => {
    if (bone.parent && bone.parent !== bone.name && names.has(bone.parent)) {
      const siblings = children.get(bone.parent) ?? []
      siblings.push(index)
      children.set(bone.parent, siblings)
    } else {
      roots.push(index)
    }
  })

  const filter = options.filter?.trim().toLowerCase() ?? ''
  const matches = (value: string) => value.toLowerCase().includes(filter)
  /** Bones that match the filter themselves or through a descendant/locator. */
  const relevant = new Set<string>()
  if (filter) {
    const visit = (index: number, seen: Set<number>): boolean => {
      if (seen.has(index)) return false
      seen.add(index)
      const bone = bones[index]!
      let hit = matches(bone.name) || Object.keys(bone.locators ?? {}).some(matches)
      for (const child of children.get(bone.name) ?? []) hit = visit(child, seen) || hit
      if (hit) relevant.add(bone.name)
      return hit
    }
    const seen = new Set<number>()
    for (const root of roots) visit(root, seen)
    bones.forEach((_, index) => visit(index, seen))
  }

  const rows: OutlinerRow[] = []
  const emitted = new Set<number>()
  const emit = (index: number, depth: number) => {
    if (emitted.has(index)) return
    emitted.add(index)
    const bone = bones[index]!
    if (filter && !relevant.has(bone.name)) return
    const childIndexes = children.get(bone.name) ?? []
    const locators = Object.keys(bone.locators ?? {})
    const hasChildren = childIndexes.length > 0 || bone.cubes.length > 0 || locators.length > 0
    const expanded = filter ? true : options.isExpanded(bone.name)
    rows.push({
      kind: 'bone',
      key: `bone:${bone.name}`,
      bone,
      boneIndex: index,
      depth,
      hasChildren,
      expanded
    })
    if (!expanded) {
      // Collapsed subtrees still count as emitted so they are not promoted to roots.
      const pending = [...childIndexes]
      while (pending.length > 0) {
        const child = pending.pop()!
        if (emitted.has(child)) continue
        emitted.add(child)
        pending.push(...(children.get(bones[child]!.name) ?? []))
      }
      return
    }
    // Own elements first, then child bones — the layout Blockbench uses for
    // imported Bedrock geometry.
    const showContents = !filter || matches(bone.name)
    if (showContents) {
      bone.cubes.forEach((_, cubeIndex) => {
        rows.push({
          kind: 'cube',
          key: `cube:${bone.name}:${cubeIndex}`,
          bone,
          cubeIndex,
          depth: depth + 1
        })
      })
    }
    locators.forEach((name, locatorIndex) => {
      if (filter && !showContents && !matches(name)) return
      rows.push({
        kind: 'locator',
        key: `locator:${bone.name}:${name}`,
        bone,
        name,
        locatorIndex,
        depth: depth + 1
      })
    })
    for (const child of childIndexes) emit(child, depth + 1)
  }
  for (const root of roots) emit(root, 0)
  // Parent cycles leave members unreachable from any root; surface them too.
  bones.forEach((_, index) => emit(index, 0))
  return rows
}

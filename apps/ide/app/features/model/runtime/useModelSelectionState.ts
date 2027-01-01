import {
  restoreModelView,
  type ModelEditTool,
  type ModelCameraView,
  type ModelSidePanel,
  type ModelViewportSettings
} from './modelViewSettings'
import { Cell } from '~/shared/cell'
import { createMemo, createSignal, type Accessor } from '@solidjs/signals'
import { whenSettled } from '~/shared/settled'
import {
  snapToStep,
  type EditableBone,
  type EditableCube,
  type FaceName,
  type GeometryDocument,
  type ModelElementRef
} from '@salplabs/editor-model'
import { type ModelSelectionSnapshot } from '../modelEditorResource'

// Drops and viewport transforms identify bones by name. Never edit an arbitrary match.
export function uniqueBone(bones: readonly EditableBone[], name: string) {
  let match: EditableBone | undefined
  for (const bone of bones) {
    if (bone.name !== name) continue
    if (match) return undefined
    match = bone
  }
  return match
}

type CubeRef = Extract<ModelElementRef, { kind: 'cube' }>
type Selection =
  | { kind: 'bone'; bone: string; names: string[] }
  | (CubeRef & { others?: CubeRef[] })
  | Extract<ModelElementRef, { kind: 'locator' }>

export type SelectedCube = { bone: EditableBone; index: number; cube: EditableCube }

export function createFaceSelection(initial: FaceName) {
  const [selectedFaces, writeFaces] = createSignal<FaceName[]>([initial])
  const selectedFace = createMemo(() => selectedFaces().at(-1)!)

  /** The last face picked has the handles. A drag needs the new list before the flush. */
  function selectFace(face: FaceName, add = false) {
    return writeFaces(current => {
      if (!add || (current.length === 1 && current[0] === face)) return [face]
      return current.includes(face) ? current.filter(entry => entry !== face) : [...current, face]
    })
  }
  return { selectedFaces, selectedFace, selectFace }
}

type ModelSelectionPersistSnapshot = {
  tool: ModelEditTool
  cameraView: ModelCameraView
  viewport: ModelViewportSettings
  sidePanel: ModelSidePanel
  snap: boolean
  selectedFace: FaceName
  texturePath: string | null
  uvPxPerTexel: number
  expandedBones: Record<string, boolean>
  hiddenBones: Record<string, boolean>
  selectedAnimation: string | null
  animateTime: number
}

type ModelSelectionStateOptions = {
  storedModelView: Record<string, unknown>
  document: Accessor<GeometryDocument | null>
  sidePanel: Accessor<ModelSidePanel>
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  emitState: () => void
  getPreview: () => { setCameraView?: (view: ModelCameraView) => void } | null
  /** Extra fields written into session view state alongside selection UI. */
  getViewPersistExtras: () => {
    texturePath: string | null
    uvPxPerTexel: number
    selectedAnimation: string | null
    animateTime: number
  }
  writeSessionModelView: (next: ModelSelectionPersistSnapshot) => void
}

/** Owns bone/cube/locator/tool/camera/face selection and model view persistence. */
export function useModelSelectionState(options: ModelSelectionStateOptions) {
  const restored = restoreModelView(options.storedModelView)
  const [selectedGeometryIndex, setSelectedGeometryIndex] = createSignal(0)
  const selected = new Cell<Selection | null>(null)
  const selectedBoneName = createMemo(() => selected.value?.bone ?? null)
  const selectedBoneNameNow = () => selected.now?.bone ?? null
  const selectedBoneGroup = createMemo(() => {
    const lead = selected.value
    if (!lead) return []
    return lead.kind === 'bone' ? lead.names : [lead.bone]
  })
  const selectedCubeIndex = createMemo(() => {
    const lead = selected.value
    return lead?.kind === 'cube' ? lead.index : null
  })
  const selectedLocatorName = createMemo(() => {
    const lead = selected.value
    return lead?.kind === 'locator' ? lead.name : null
  })

  const [tool, writeTool] = createSignal<ModelEditTool>(restored.tool)
  const [cameraView, writeCameraView] = createSignal<ModelCameraView>(restored.cameraView)
  const [snap, writeSnap] = createSignal(restored.snap)
  const { selectedFace, selectedFaces, selectFace } = createFaceSelection(restored.selectedFace)
  const [viewport, writeViewport] = createSignal(restored.viewport)
  const [expandedBones, setExpandedBones] = createSignal(restored.expandedBones)
  const [hiddenBones, setHiddenBones] = createSignal(restored.hiddenBones)

  const activeGeometry = createMemo(
    () => options.document()?.geometries[selectedGeometryIndex()] ?? null,
    { equals: false }
  )
  const bones = createMemo(() => activeGeometry()?.bones ?? [], { equals: false })
  const boneByName = createMemo(() => new Map(bones().map(bone => [bone.name, bone])), {
    equals: false
  })
  const currentBone = createMemo(
    () => {
      const name = selectedBoneName()
      return name ? (boneByName().get(name) ?? null) : null
    },
    { equals: false }
  )
  const currentCube = createMemo(
    () => {
      const bone = currentBone()
      const index = selectedCubeIndex()
      return bone && index !== null ? (bone.cubes[index] ?? null) : null
    },
    { equals: false }
  )
  const currentLocator = createMemo(
    () => {
      const bone = currentBone()
      const name = selectedLocatorName()
      return bone && name !== null ? (bone.locators?.[name] ?? null) : null
    },
    { equals: false }
  )
  /** Every selected cube, primary first. Empty unless the primary selection is a cube. */
  const selectedCubes = createMemo<SelectedCube[]>(
    () => {
      const bone = currentBone()
      const index = selectedCubeIndex()
      const primary = bone && index !== null ? bone.cubes[index] : undefined
      if (!bone || index === null || !primary) return []
      const result: SelectedCube[] = [{ bone, index, cube: primary }]
      const lead = selected.value
      if (lead?.kind === 'cube' && lead.others) {
        for (const ref of lead.others) {
          const owner = boneByName().get(ref.bone)
          const cube = owner?.cubes[ref.index]
          if (owner && cube) result.push({ bone: owner, index: ref.index, cube })
        }
      }
      return result
    },
    { equals: false }
  )
  const selectionCount = createMemo(() => {
    if (selectedLocatorName() !== null) return 1
    if (selectedCubeIndex() !== null) return Math.max(1, selectedCubes().length)
    return selectedBoneGroup().length
  })
  const selectionKind = createMemo<'cube' | 'bone' | 'locator' | null>(() => {
    if (currentCube()) return 'cube'
    if (currentLocator()) return 'locator'
    if (currentBone()) return 'bone'
    return null
  })
  const currentElementLocked = createMemo(() => {
    const bone = currentBone()
    if (!bone) return false
    return options.isElementLocked(bone.name, selectedCubeIndex(), selectedLocatorName())
  })

  const editSelection = createMemo(() => {
    const bone = currentBone()
    if (!bone) return null
    // Animation channels are bone-level — attach gizmos to the bone pivot while animating.
    if (options.sidePanel() === 'animate') {
      return { bone: bone.name, cube: null, locator: null, face: null }
    }
    return {
      bone: bone.name,
      cube: selectedCubeIndex(),
      locator: selectedLocatorName(),
      face: currentCube() ? selectedFace() : null
    }
  })

  const hiddenBoneNames = createMemo(() =>
    Object.keys(hiddenBones()).filter(name => hiddenBones()[name])
  )

  function boneDepth(bone: EditableBone): number {
    let depth = 0
    let parent = bone.parent
    const seen = new Set<string>()
    while (parent && !seen.has(parent)) {
      seen.add(parent)
      depth += 1
      parent = boneByName().get(parent)?.parent
    }
    return Math.min(depth, 8)
  }

  const boneChildren = createMemo(() => {
    const children = new Map<string, EditableBone[]>()
    for (const bone of bones()) {
      if (!bone.parent) continue
      const siblings = children.get(bone.parent) ?? []
      siblings.push(bone)
      children.set(bone.parent, siblings)
    }
    return children
  })

  function boneSubtree(root: EditableBone): EditableBone[] {
    const result: EditableBone[] = []
    const seen = new Set<EditableBone>()
    const pending = [root]
    for (let i = 0; i < pending.length; i++) {
      const bone = pending[i]!
      if (seen.has(bone)) continue
      seen.add(bone)
      result.push(bone)
      pending.push(...(boneChildren().get(bone.name) ?? []))
    }
    return result
  }

  /** Remove descendants whose ancestor is also selected so group transforms do not double-apply. */
  function selectedBoneRoots(): EditableBone[] {
    const geometry = activeGeometry()
    if (!geometry) return []
    const selected = new Set(selectedBoneGroup())
    return geometry.bones.filter(bone => {
      if (!selected.has(bone.name)) return false
      let parent = bone.parent
      const seen = new Set<string>()
      while (parent && !seen.has(parent)) {
        if (selected.has(parent)) return false
        seen.add(parent)
        parent = boneByName().get(parent)?.parent
      }
      return true
    })
  }

  function captureSelection(): ModelSelectionSnapshot {
    const lead = selected.now
    return {
      geometry: selectedGeometryIndex(),
      bone: lead?.bone ?? null,
      cube: lead?.kind === 'cube' ? lead.index : null,
      locator: lead?.kind === 'locator' ? lead.name : null,
      face: selectedFace()
    }
  }

  function restoreSelection(
    selection: ModelSelectionSnapshot,
    count = options.document()?.geometries.length ?? 0
  ) {
    const index = Math.max(0, Math.min(selection.geometry, count - 1))
    setSelectedGeometryIndex(index)
    const { bone, cube, locator } = selection
    if (bone === null) selected.set(null)
    else if (cube !== null) selected.set({ kind: 'cube', bone, index: cube })
    else if (locator !== null) selected.set({ kind: 'locator', bone, name: locator })
    else selected.set({ kind: 'bone', bone, names: [bone] })
    selectFace(selection.face)
    return index
  }

  function isBoneExpanded(name: string): boolean {
    return expandedBones()[name] === true
  }

  function setBoneExpanded(name: string, expanded: boolean) {
    if (isBoneExpanded(name) === expanded) return
    setExpandedBones({ ...expandedBones(), [name]: expanded })
  }

  function toggleBoneExpanded(name: string) {
    setBoneExpanded(name, !isBoneExpanded(name))
  }

  function isBoneVisible(name: string): boolean {
    return hiddenBones()[name] !== true
  }

  function toggleBoneVisibility(name: string) {
    setHiddenBones({ ...hiddenBones(), [name]: isBoneVisible(name) })
  }

  function renameOutlinerKeys(from: string, to: string) {
    if (from === to) return
    const lead = selected.now
    if (lead) {
      const bone = lead.bone === from ? to : lead.bone
      if (lead.kind === 'bone')
        selected.set({
          kind: 'bone',
          bone,
          names: lead.names.map(name => (name === from ? to : name))
        })
      else if (lead.kind === 'cube')
        selected.set({
          ...lead,
          bone,
          others: lead.others?.map(ref => (ref.bone === from ? { ...ref, bone: to } : ref))
        })
      else selected.set({ ...lead, bone })
    }
    const expanded = expandedBones()
    if (expanded[from]) {
      const next = { ...expanded }
      Reflect.deleteProperty(next, from)
      next[to] = true
      setExpandedBones(next)
    }
    const hidden = hiddenBones()
    if (hidden[from]) {
      const next = { ...hidden }
      Reflect.deleteProperty(next, from)
      next[to] = true
      setHiddenBones(next)
    }
  }

  function enterEditTool() {
    if (tool() === 'select') writeTool('move')
  }

  /** Drops other kinds of elements because transforms operate on one kind at a time. */
  function applyOutlinerSelection(lead: ModelElementRef, refs?: readonly ModelElementRef[]) {
    if (lead.kind === 'bone') {
      const names: string[] = []
      if (refs) for (const ref of refs) if (ref.kind === 'bone') names.push(ref.bone)
      if (!names.includes(lead.bone)) names.push(lead.bone)
      selected.set({ kind: 'bone', bone: lead.bone, names })
    } else if (lead.kind === 'cube' && refs) {
      const others = refs.filter(
        (ref): ref is CubeRef =>
          ref.kind === 'cube' && (ref.bone !== lead.bone || ref.index !== lead.index)
      )
      selected.set({ ...lead, others })
    } else selected.set(lead)
  }

  function setOutlinerSelection(refs: readonly ModelElementRef[], primary: ModelElementRef | null) {
    const lead = primary ?? refs.at(-1)
    if (!lead) return clearSelection()
    applyOutlinerSelection(lead, refs)
    enterEditTool()
    options.emitState()
  }

  function toggleSelection(ref: ModelElementRef) {
    const lead = selected.now
    if (ref.kind === 'cube' && lead?.kind === 'cube') {
      const next: CubeRef[] = []
      let removed = false
      for (const { bone, index } of selectedCubes()) {
        if (bone.name === ref.bone && index === ref.index) removed = true
        else next.push({ kind: 'cube', bone: bone.name, index })
      }
      const primary = removed ? next.pop() : ref
      if (!primary) return clearSelection()
      selected.set({ ...primary, others: next })
    } else if (ref.kind === 'bone' && lead?.kind === 'bone') {
      const names = lead.names.includes(ref.bone)
        ? lead.names.filter(name => name !== ref.bone)
        : [...lead.names, ref.bone]
      if (!names.length) return clearSelection()
      selected.set({ kind: 'bone', bone: names.at(-1)!, names })
    } else return setOutlinerSelection([ref], ref)
    options.emitState()
  }

  function clearSelection() {
    selected.set(null)
    options.emitState()
  }

  function selectBone({ name }: EditableBone) {
    selected.set({ kind: 'bone', bone: name, names: [name] })
    enterEditTool()
    options.emitState()
  }

  function selectKeyBone(name: string) {
    // A channel can outlive its bone and remain editable in the timeline.
    selected.set({ kind: 'bone', bone: name, names: [name] })
    if (boneByName().has(name)) enterEditTool()
    options.emitState()
  }

  function selectPosedBone(bone: string) {
    const lead = selected.now
    if (lead?.kind === 'bone' && lead.bone === bone) return
    selected.set({ kind: 'bone', bone, names: [bone] })
  }

  function selectCube(bone: EditableBone, index: number) {
    selected.set({ kind: 'cube', bone: bone.name, index })
    revealBone(bone.name)
    enterEditTool()
    options.emitState()
  }

  function selectLocator(bone: EditableBone, name: string) {
    selected.set({ kind: 'locator', bone: bone.name, name })
    revealBone(bone.name)
    enterEditTool()
    options.emitState()
  }

  /** Expand `name` and all of its ancestors so its rows are visible. */
  function revealBone(name: string) {
    const next = { ...expandedBones() }
    let changed = false
    let current: string | undefined = name
    const seen = new Set<string>()
    while (current && !seen.has(current)) {
      seen.add(current)
      if (next[current] !== true) {
        next[current] = true
        changed = true
      }
      current = boneByName().get(current)?.parent
    }
    if (changed) setExpandedBones(next)
  }

  /** Selects a bone and shows its row. */
  function selectBoneByName(name: string) {
    const bone = boneByName().get(name)
    if (!bone) return
    revealBone(name)
    selectBone(bone)
  }

  function setAllBonesExpanded(expanded: boolean) {
    setExpandedBones(expanded ? Object.fromEntries(bones().map(bone => [bone.name, true])) : {})
  }

  function writeModelViewState() {
    const extras = options.getViewPersistExtras()
    options.writeSessionModelView({
      tool: tool(),
      cameraView: cameraView(),
      viewport: { ...viewport() },
      sidePanel: options.sidePanel(),
      snap: snap(),
      selectedFace: selectedFace(),
      texturePath: extras.texturePath,
      uvPxPerTexel: extras.uvPxPerTexel,
      expandedBones: { ...expandedBones() },
      hiddenBones: { ...hiddenBones() },
      selectedAnimation: extras.selectedAnimation,
      animateTime: extras.animateTime
    })
  }

  let isPersisting = false
  /** Stores the view after the flush, when everything the command set can be read. */
  function persistModelViewState() {
    if (isPersisting) return
    isPersisting = true
    void whenSettled(
      () => {
        isPersisting = false
        writeModelViewState()
      },
      { owner: null }
    )
  }

  function setSnap(next: boolean) {
    writeSnap(next)
    options.emitState()
  }

  function snapModelValue(value: number): number {
    return snap() ? snapToStep(value, viewport().snapStep) : value
  }

  function updateViewport(patch: Partial<ModelViewportSettings>) {
    writeViewport({ ...viewport(), ...patch })
    persistModelViewState()
    options.emitState()
  }

  function setAllBonesVisible() {
    setHiddenBones({})
  }

  function setCameraView(view: ModelCameraView) {
    writeCameraView(view)
    // Axis views are orthographic in the viewer; keep the HUD toggle in sync.
    writeViewport({
      ...viewport(),
      projection: view === 'perspective' ? 'perspective' : 'orthographic'
    })
    options.getPreview()?.setCameraView?.(view)
    persistModelViewState()
    options.emitState()
  }

  function clearOutlinerVisibility() {
    setExpandedBones({})
    setHiddenBones({})
  }

  return {
    restoredSidePanel: restored.sidePanel,
    selectedGeometryIndex,
    selectedBoneName,
    selectedBoneNameNow,
    selectKeyBone,
    selectPosedBone,
    selectedBoneGroup,
    selectedCubeIndex,
    selectedCubes,
    selectionCount,
    selectedLocatorName,
    tool,
    writeTool,
    cameraView,
    viewport,
    writeViewport,
    updateViewport,
    snap,
    selectedFace,
    selectedFaces,
    selectFace,
    expandedBones,
    setExpandedBones,
    hiddenBones,
    setHiddenBones,
    activeGeometry,
    bones,
    boneByName,
    currentBone,
    currentCube,
    currentLocator,
    selectionKind,
    currentElementLocked,
    editSelection,
    hiddenBoneNames,
    boneDepth,
    boneSubtree,
    selectedBoneRoots,
    captureSelection,
    restoreSelection,
    setBoneExpanded,
    toggleBoneExpanded,
    isBoneVisible,
    toggleBoneVisibility,
    renameOutlinerKeys,
    selectBone,
    selectBoneByName,
    applyOutlinerSelection,
    setOutlinerSelection,
    toggleSelection,
    clearSelection,
    selectCube,
    selectLocator,
    revealBone,
    setAllBonesExpanded,
    setAllBonesVisible,
    writeModelViewState,
    persistModelViewState,
    setSnap,
    snapModelValue,
    setCameraView,
    clearOutlinerVisibility
  }
}
export type ModelSelection = ReturnType<typeof useModelSelectionState>

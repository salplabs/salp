import type { Accessor, Signal } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import { createMemo as computed, createSignal as ref } from '@solidjs/signals'
import {
  type EditableBone,
  type EditableCube,
  type FaceName,
  type GeometryDocument,
  type ModelElementRef,
  snapToStep
} from '@salplabs/editor-model'
import type { EditorPanelLayoutState } from '~/workbench/panels/editorPanels'
import type { ModelSelectionSnapshot } from '../modelEditorResource'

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

export type ModelEditTool = 'select' | 'move' | 'rotate' | 'scale' | 'pivot'
export type ModelCameraView =
  | 'perspective'
  | 'front'
  | 'back'
  | 'left'
  | 'right'
  | 'top'
  | 'bottom'
  | 'side'
export type ModelSidePanel = 'none' | 'texture' | 'animate'

export const MODEL_CAMERA_VIEWS = [
  'perspective',
  'front',
  'back',
  'left',
  'right',
  'top',
  'bottom',
  'side'
] as const

/** Stable identity of a cube inside the active geometry. */
function cubeSelectionKey(bone: string, index: number): string {
  return `${bone}\u0000${index}`
}

export type SelectedCube = { bone: EditableBone; index: number; cube: EditableCube }

export type ModelViewportSettings = {
  projection: 'perspective' | 'orthographic'
  grid: boolean
  wireframe: boolean
  transformSpace: 'local' | 'world'
  /** Translation snap increment in model pixels. */
  snapStep: number
  /** Rotation snap increment in degrees. */
  rotationSnapStep: number
  /** Resizing a cube resizes the face mappings that fitted it. */
  keepUvFitted: boolean
}

export const MODEL_SNAP_STEPS = [1, 0.5, 0.25, 0.125, 0.0625] as const
export const MODEL_ROTATION_SNAP_STEPS = [45, 22.5, 15, 5, 1] as const

export function restoreViewportSettings(value: unknown): ModelViewportSettings {
  const stored = storedRecord(value)
  const pick = <T>(allowed: readonly T[], candidate: unknown, fallback: T): T =>
    allowed.includes(candidate as T) ? (candidate as T) : fallback
  return {
    projection: pick(['perspective', 'orthographic'] as const, stored.projection, 'perspective'),
    grid: typeof stored.grid === 'boolean' ? stored.grid : true,
    wireframe: typeof stored.wireframe === 'boolean' ? stored.wireframe : false,
    transformSpace: pick(['local', 'world'] as const, stored.transformSpace, 'local'),
    snapStep: pick(MODEL_SNAP_STEPS, stored.snapStep, 1),
    rotationSnapStep: pick(MODEL_ROTATION_SNAP_STEPS, stored.rotationSnapStep, 15),
    keepUvFitted: typeof stored.keepUvFitted === 'boolean' ? stored.keepUvFitted : true
  }
}

export function storedRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function storedBooleanRecord(value: unknown): Record<string, boolean> {
  return Object.fromEntries(
    Object.entries(storedRecord(value)).filter(([, entry]) => typeof entry === 'boolean')
  ) as Record<string, boolean>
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
  layout: EditorPanelLayoutState
  selectedAnimation: string | null
  animateTime: number
}

type ModelSelectionStateOptions = {
  storedModelView: Record<string, unknown>
  document: Signal<GeometryDocument | null>
  sidePanel: Accessor<ModelSidePanel>
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  emitState: () => void
  getPreview: () => { setCameraView?: (view: ModelCameraView) => void } | null
  /** Extra fields written into session view state alongside selection UI. */
  getViewPersistExtras: () => {
    texturePath: string | null
    uvPxPerTexel: number
    layout: EditorPanelLayoutState
    selectedAnimation: string | null
    animateTime: number
  }
  writeSessionModelView: (next: ModelSelectionPersistSnapshot) => void
}

/** Owns bone/cube/locator/tool/camera/face selection and model view persistence. */
export function useModelSelectionState(options: ModelSelectionStateOptions) {
  const storedModelView = options.storedModelView
  const restoredSidePanel = ['none', 'texture', 'animate'].includes(
    String(storedModelView.sidePanel)
  )
    ? (String(storedModelView.sidePanel) as ModelSidePanel)
    : 'none'
  const restoredPanelLayout = storedRecord(
    storedModelView.layout
  ) as Partial<EditorPanelLayoutState>

  const selectedGeometryIndex = ref(0)
  const selectedBoneName = ref<string | null>(null)
  /** Additional bone roots selected with Cmd/Ctrl-click or Shift-click. */
  const selectedBoneGroup = ref<string[]>([])
  const selectedCubeIndex = ref<number | null>(null)
  /** Cubes selected together with the primary cube ({@link cubeSelectionKey}). */
  const selectedCubeGroup = ref<string[]>([])
  const selectedLocatorName = ref<string | null>(null)
  const restoringSelection = ref(false)
  let restoreSelectionGeneration = 0
  const restoredTool = ['select', 'move', 'rotate', 'scale', 'pivot'].includes(
    String(storedModelView.tool)
  )
    ? (String(storedModelView.tool) as ModelEditTool)
    : 'select'
  const restoredCameraView = (MODEL_CAMERA_VIEWS as readonly string[]).includes(
    String(storedModelView.cameraView)
  )
    ? (String(storedModelView.cameraView) as ModelCameraView)
    : 'perspective'
  const tool = ref<ModelEditTool>(restoredTool)
  const cameraView = ref<ModelCameraView>(restoredCameraView)
  const snap = ref(typeof storedModelView.snap === 'boolean' ? Boolean(storedModelView.snap) : true)
  const restoredFace = ['north', 'south', 'east', 'west', 'up', 'down'].includes(
    String(storedModelView.selectedFace)
  )
    ? (String(storedModelView.selectedFace) as FaceName)
    : 'north'
  const selectedFace = ref<FaceName>(restoredFace)
  const viewport = ref<ModelViewportSettings>(restoreViewportSettings(storedModelView.viewport))
  /** Outliner: bones start collapsed; keys present = expanded. */
  const expandedBones = ref<Record<string, boolean>>(
    storedBooleanRecord(storedModelView.expandedBones)
  )
  /** Session-only outliner visibility; keys present = hidden in the viewport. */
  const hiddenBones = ref<Record<string, boolean>>(storedBooleanRecord(storedModelView.hiddenBones))

  const activeGeometry = computed(
    () => options.document[0]()?.geometries[selectedGeometryIndex[0]()] ?? null,
    { equals: false }
  )
  const bones = computed(() => activeGeometry()?.bones ?? [], { equals: false })
  const boneByName = computed(() => new Map(bones().map(bone => [bone.name, bone])), {
    equals: false
  })
  const currentBone = computed(
    () => {
      const name = selectedBoneName[0]()
      return name ? (boneByName().get(name) ?? null) : null
    },
    { equals: false }
  )
  const currentCube = computed(
    () => {
      const bone = currentBone()
      const selectedCubeIndexValue1 = selectedCubeIndex[0]()
      return bone && selectedCubeIndexValue1 !== null
        ? (bone.cubes[selectedCubeIndexValue1] ?? null)
        : null
    },
    { equals: false }
  )
  const currentLocator = computed(
    () => {
      const bone = currentBone()
      const selectedLocatorNameValue2 = selectedLocatorName[0]()
      return bone && selectedLocatorNameValue2 !== null
        ? (bone.locators?.[selectedLocatorNameValue2] ?? null)
        : null
    },
    { equals: false }
  )
  /** Every selected cube, primary first. Empty unless the primary selection is a cube. */
  const selectedCubes = computed<SelectedCube[]>(
    () => {
      const bone = currentBone()
      const index = selectedCubeIndex[0]()
      const primary = bone && index !== null ? bone.cubes[index] : undefined
      if (!bone || index === null || !primary) return []
      const result: SelectedCube[] = [{ bone, index, cube: primary }]
      const primaryKey = cubeSelectionKey(bone.name, index)
      for (const key of selectedCubeGroup[0]()) {
        if (key === primaryKey) continue
        const separator = key.lastIndexOf('\u0000')
        const owner = boneByName().get(key.slice(0, separator))
        const cubeIndex = Number(key.slice(separator + 1))
        const cube = owner?.cubes[cubeIndex]
        if (owner && cube) result.push({ bone: owner, index: cubeIndex, cube })
      }
      return result
    },
    { equals: false }
  )
  const selectionCount = computed(() => {
    if (selectedLocatorName[0]() !== null) return 1
    if (selectedCubeIndex[0]() !== null) return Math.max(1, selectedCubes().length)
    return selectedBoneGroup[0]().length
  })
  const selectionKind = computed<'cube' | 'bone' | 'locator' | null>(() => {
    if (currentCube()) return 'cube'
    if (currentLocator()) return 'locator'
    if (currentBone()) return 'bone'
    return null
  })
  const currentElementLocked = computed(() => {
    const bone = currentBone()
    if (!bone) return false
    return options.isElementLocked(bone.name, selectedCubeIndex[0](), selectedLocatorName[0]())
  })

  const editSelection = computed(() => {
    const currentBoneValue3 = currentBone()
    if (!currentBoneValue3) return null
    // Animation channels are bone-level — attach gizmos to the bone pivot while animating.
    if (options.sidePanel() === 'animate') {
      return { bone: currentBoneValue3.name, cube: null, locator: null, face: null }
    }
    return {
      bone: currentBoneValue3.name,
      cube: selectedCubeIndex[0](),
      locator: selectedLocatorName[0](),
      face: currentCube() ? selectedFace[0]() : null
    }
  })

  const viewportEditTool = computed(() => {
    const toolValue4 = tool[0]()
    if (
      toolValue4 === 'select' ||
      toolValue4 === 'move' ||
      toolValue4 === 'rotate' ||
      toolValue4 === 'scale' ||
      toolValue4 === 'pivot'
    )
      return toolValue4
    return null
  })

  const hiddenBoneNames = computed(() =>
    Object.keys(hiddenBones[0]()).filter(name => hiddenBones[0]()[name])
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

  const boneChildren = computed(() => {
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
    while (pending.length) {
      const bone = pending.shift()!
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
    const selected = new Set(selectedBoneGroup[0]())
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
    return {
      geometry: selectedGeometryIndex[0](),
      bone: selectedBoneName[0](),
      cube: selectedCubeIndex[0](),
      locator: selectedLocatorName[0](),
      face: selectedFace[0]()
    }
  }

  /**
   * Restore a selection. `geometryCount` is the document's, when the caller
   * has just set a new one that reads here only once the batch settles.
   */
  function restoreSelection(selection: ModelSelectionSnapshot, geometryCount?: number) {
    const generation = ++restoreSelectionGeneration
    restoringSelection[1](true)
    selectedGeometryIndex[1](
      Math.min(
        Math.max(0, selection.geometry),
        Math.max(0, (geometryCount ?? options.document[0]()?.geometries.length ?? 1) - 1)
      )
    )
    selectedBoneName[1](selection.bone)
    selectedCubeIndex[1](selection.cube)
    selectedLocatorName[1](selection.locator)
    selectedBoneGroup[1](selection.bone ? [selection.bone] : [])
    selectedCubeGroup[1]([])
    selectedFace[1](selection.face)
    // The selectedGeometryIndex subscription runs in the next scheduler flush. Keep
    // this guard alive through that flush so it cannot replace the restored
    // bone/cube/locator with the first element of the geometry.
    void whenSettled(() => {
      if (generation === restoreSelectionGeneration) restoringSelection[1](false)
    })
  }

  function isBoneExpanded(name: string): boolean {
    return expandedBones[0]()[name] === true
  }

  function setBoneExpanded(name: string, expanded: boolean) {
    if (isBoneExpanded(name) === expanded) return
    expandedBones[1]({ ...expandedBones[0](), [name]: expanded })
  }

  function toggleBoneExpanded(name: string) {
    setBoneExpanded(name, !isBoneExpanded(name))
  }

  function isBoneVisible(name: string): boolean {
    return hiddenBones[0]()[name] !== true
  }

  function toggleBoneVisibility(name: string) {
    hiddenBones[1]({ ...hiddenBones[0](), [name]: isBoneVisible(name) })
  }

  function renameOutlinerKeys(from: string, to: string) {
    if (from === to) return
    selectedBoneGroup[1](names => names.map(name => (name === from ? to : name)))
    selectedCubeGroup[1](keys =>
      keys.map(key => {
        const separator = key.lastIndexOf('\u0000')
        return key.slice(0, separator) === from
          ? cubeSelectionKey(to, Number(key.slice(separator + 1)))
          : key
      })
    )
    const expandedBonesValue5 = expandedBones[0]()
    if (expandedBonesValue5[from]) {
      const next = { ...expandedBonesValue5 }
      Reflect.deleteProperty(next, from)
      next[to] = true
      expandedBones[1](next)
    }
    const hiddenBonesValue6 = hiddenBones[0]()
    if (hiddenBonesValue6[from]) {
      const next = { ...hiddenBonesValue6 }
      Reflect.deleteProperty(next, from)
      next[to] = true
      hiddenBones[1](next)
    }
  }

  function selectBone(bone: EditableBone) {
    selectedBoneName[1](bone.name)
    selectedCubeIndex[1](null)
    selectedCubeGroup[1]([])
    selectedLocatorName[1](null)
    selectedBoneGroup[1]([bone.name])
    enterEditTool()
    options.emitState()
  }

  function enterEditTool() {
    if (tool[0]() === 'select') tool[1]('move')
  }

  /**
   * Apply an outliner (multi-)selection. The primary element decides the
   * selection kind; elements of another kind are dropped because transforms
   * and the inspector operate on one kind at a time.
   */
  function setOutlinerSelection(refs: readonly ModelElementRef[], primary: ModelElementRef | null) {
    const lead = primary ?? refs.at(-1) ?? null
    if (!lead) {
      clearSelection()
      return
    }
    applyOutlinerSelection(lead, refs)
    enterEditTool()
    options.emitState()
  }

  function applyOutlinerSelection(lead: ModelElementRef, refs: readonly ModelElementRef[] = []) {
    selectedBoneName[1](lead.bone)
    if (lead.kind === 'locator') {
      selectedCubeIndex[1](null)
      selectedCubeGroup[1]([])
      selectedLocatorName[1](lead.name)
      selectedBoneGroup[1]([lead.bone])
    } else if (lead.kind === 'cube') {
      selectedCubeIndex[1](lead.index)
      selectedLocatorName[1](null)
      selectedBoneGroup[1]([lead.bone])
      selectedCubeGroup[1](
        refs.flatMap(ref => (ref.kind === 'cube' ? [cubeSelectionKey(ref.bone, ref.index)] : []))
      )
    } else {
      selectedCubeIndex[1](null)
      selectedCubeGroup[1]([])
      selectedLocatorName[1](null)
      const names = refs.flatMap(ref => (ref.kind === 'bone' ? [ref.bone] : []))
      selectedBoneGroup[1](names.includes(lead.bone) ? names : [...names, lead.bone])
    }
  }

  /** Shift/Ctrl-click in the viewport: toggle a cube or bone in the current selection. */
  function toggleSelection(ref: ModelElementRef) {
    const selectedBoneNameValue8 = selectedBoneName[0]()
    const selectedCubeIndexValue7 = selectedCubeIndex[0]()
    if (ref.kind === 'cube' && selectedCubeIndexValue7 !== null && selectedBoneNameValue8) {
      const key = cubeSelectionKey(ref.bone, ref.index)
      const current = selectedCubes().map(entry => cubeSelectionKey(entry.bone.name, entry.index))
      const next = current.includes(key)
        ? current.filter(entry => entry !== key)
        : [...current, key]
      if (next.length === 0) return clearSelection()
      const lead = next.at(-1)!
      const separator = lead.lastIndexOf('\u0000')
      selectedBoneName[1](lead.slice(0, separator))
      selectedCubeIndex[1](Number(lead.slice(separator + 1)))
      selectedCubeGroup[1](next)
      selectedBoneGroup[1]([selectedBoneNameValue8])
      options.emitState()
      return
    }
    const selectedBoneGroupValue9 = selectedBoneGroup[0]()
    if (
      ref.kind === 'bone' &&
      selectedCubeIndexValue7 === null &&
      selectedLocatorName[0]() === null &&
      selectedBoneNameValue8
    ) {
      const next = selectedBoneGroupValue9.includes(ref.bone)
        ? selectedBoneGroupValue9.filter(name => name !== ref.bone)
        : [...selectedBoneGroupValue9, ref.bone]
      if (next.length === 0) return clearSelection()
      selectedBoneGroup[1](next)
      selectedBoneName[1](next.at(-1)!)
      options.emitState()
      return
    }
    setOutlinerSelection([ref], ref)
  }

  function clearSelection() {
    selectedBoneName[1](null)
    selectedCubeIndex[1](null)
    selectedCubeGroup[1]([])
    selectedLocatorName[1](null)
    selectedBoneGroup[1]([])
    options.emitState()
  }

  function selectCube(bone: EditableBone, index: number) {
    selectedBoneName[1](bone.name)
    selectedBoneGroup[1]([bone.name])
    selectedCubeIndex[1](index)
    selectedCubeGroup[1]([])
    selectedLocatorName[1](null)
    revealBone(bone.name)
    enterEditTool()
    options.emitState()
  }

  function selectLocator(bone: EditableBone, name: string) {
    selectedBoneName[1](bone.name)
    selectedBoneGroup[1]([bone.name])
    selectedCubeIndex[1](null)
    selectedCubeGroup[1]([])
    selectedLocatorName[1](name)
    revealBone(bone.name)
    enterEditTool()
    options.emitState()
  }

  /** Expand `name` and all of its ancestors so its rows are visible. */
  function revealBone(name: string) {
    const next = { ...expandedBones[0]() }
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
    if (changed) expandedBones[1](next)
  }

  function setAllBonesExpanded(expanded: boolean) {
    expandedBones[1](expanded ? Object.fromEntries(bones().map(bone => [bone.name, true])) : {})
  }

  function persistModelViewState() {
    const extras = options.getViewPersistExtras()
    options.writeSessionModelView({
      tool: tool[0](),
      cameraView: cameraView[0](),
      viewport: { ...viewport[0]() },
      sidePanel: options.sidePanel(),
      snap: snap[0](),
      selectedFace: selectedFace[0](),
      texturePath: extras.texturePath,
      uvPxPerTexel: extras.uvPxPerTexel,
      expandedBones: { ...expandedBones[0]() },
      hiddenBones: { ...hiddenBones[0]() },
      layout: extras.layout,
      selectedAnimation: extras.selectedAnimation,
      animateTime: extras.animateTime
    })
  }

  function setSnap(next: boolean) {
    snap[1](next)
    options.emitState()
  }

  function snapModelValue(value: number): number {
    return snap[0]() ? snapToStep(value, viewport[0]().snapStep) : value
  }

  function updateViewport(patch: Partial<ModelViewportSettings>) {
    viewport[1]({ ...viewport[0](), ...patch })
    persistModelViewState()
    options.emitState()
  }

  function setAllBonesVisible() {
    hiddenBones[1]({})
  }

  function setCameraView(view: ModelCameraView) {
    cameraView[1](view)
    // Axis views are orthographic in the viewer; keep the HUD toggle in sync.
    viewport[1]({
      ...viewport[0](),
      projection: view === 'perspective' ? 'perspective' : 'orthographic'
    })
    options.getPreview()?.setCameraView?.(view)
    persistModelViewState()
    options.emitState()
  }

  function seedSelectionFromGeometry(geometryIndex = 0, geometryCount?: number) {
    // Opening geometry should not implicitly pick its first element. Use the
    // restore guard so the geometry watcher preserves this empty selection.
    restoreSelection(
      {
        geometry: geometryIndex,
        bone: null,
        cube: null,
        locator: null,
        face: selectedFace[0]()
      },
      geometryCount
    )
  }

  function clearOutlinerVisibility() {
    expandedBones[1]({})
    hiddenBones[1]({})
  }

  return {
    restoredSidePanel,
    restoredPanelLayout,
    selectedGeometryIndex,
    selectedBoneName,
    selectedBoneGroup,
    selectedCubeIndex,
    selectedCubeGroup,
    selectedCubes,
    selectionCount,
    selectedLocatorName,
    tool,
    cameraView,
    viewport,
    updateViewport,
    snap,
    selectedFace,
    expandedBones,
    hiddenBones,
    activeGeometry,
    bones,
    boneByName,
    currentBone,
    currentCube,
    currentLocator,
    selectionKind,
    currentElementLocked,
    editSelection,
    viewportEditTool,
    hiddenBoneNames,
    boneDepth,
    boneSubtree,
    selectedBoneRoots,
    captureSelection,
    restoreSelection,
    restoringSelection,
    setBoneExpanded,
    toggleBoneExpanded,
    isBoneVisible,
    toggleBoneVisibility,
    renameOutlinerKeys,
    selectBone,
    applyOutlinerSelection,
    setOutlinerSelection,
    toggleSelection,
    clearSelection,
    selectCube,
    selectLocator,
    revealBone,
    setAllBonesExpanded,
    setAllBonesVisible,
    persistModelViewState,
    setSnap,
    snapModelValue,
    setCameraView,
    seedSelectionFromGeometry,
    clearOutlinerVisibility
  }
}

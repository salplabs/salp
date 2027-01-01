import { createMemo, createSignal, untrack } from '@solidjs/signals'
import type {
  GeometryDocument,
  KeyframeClipboard,
  ModelClipboardPayload
} from '@salplabs/editor-model'
import type { ModelResourceState } from '../../modelEditorResource'
import { MODEL_PANEL_DESCRIPTORS, type StudioFocus } from '../../modelPanels'
import { sharedModelClipboard } from '../clipboard'
import type { ModelRuntime } from '../runtime'
import type { ModelAnimationBinding } from '../animation/useModelAnimationBinding'
import type { IsElementLocked } from './locks'
import type { useModelPreviewPanel } from '../useModelPreviewPanel'
import { whenSettled } from '~/shared/settled'
import {
  restoreModelView,
  storedRecord,
  type ModelView,
  type ModelSidePanel
} from '../modelViewSettings'
import { useModelSelectionState } from '../useModelSelectionState'
import { DEFAULT_UV_PX_PER_TEXEL } from '../uvViewport'

type Host = {
  runtime: ModelRuntime
  /** Created after the state, which it needs. */
  animation: () => ModelAnimationBinding
  restoreResourceState: (state: ModelResourceState) => void
  isElementLocked: IsElementLocked
  emitState: () => void
}

/** What the studio shows: the model and its textures, the selection, the focus and the panels. */
export function createModelEditState({
  runtime,
  animation,
  restoreResourceState,
  isElementLocked,
  emitState
}: Host) {
  // Share copied elements and keyframes across model tabs.
  const [modelClipboard, setModelClipboard] =
    sharedModelClipboard<ModelClipboardPayload>('elements')
  const [keyframeClipboard, setKeyframeClipboard] =
    sharedModelClipboard<KeyframeClipboard>('keyframes')
  const sessionViewState = runtime.viewState
  const modelResource = runtime.resource
  const modelIssueError = createMemo(
    () =>
      modelResource()?.error.value ??
      Object.values(modelResource()?.sourceDocuments.value ?? {})
        .map(resource => resource?.sourceError.value ?? resource?.editError.value)
        .find(Boolean) ??
      null
  )
  const modelSourceConflict = createMemo(
    () =>
      modelResource()?.conflict.value ||
      Object.values(modelResource()?.sourceDocuments.value ?? {}).some(
        resource => resource?.sourceConflict.value
      )
  )
  async function resolveModelSourceConflict(useExternal: boolean) {
    const resource = modelResource()
    if (!resource) return
    for (const source of Object.values(resource.sourceDocuments.value)) {
      if (source?.sourceConflict.value) await source.resolveConflict(useExternal)
    }
    await resource.flush()
    if (resource !== modelResource()) return
    if (resource.value.value) restoreResourceState(resource.value.value)
    emitState()
  }
  const storedModelView = restoreModelView(sessionViewState()?.modelView)
  const [document, setDocument] = createSignal<GeometryDocument | null>(null, { equals: false })
  const [loading, setLoading] = createSignal(true)
  const [lockedElements, setLockedElements] = createSignal<Record<string, boolean>>({})
  const [texturePath, setTexturePath] = createSignal<string | null>(storedModelView.texturePath)
  const [texturePaths, setTexturePaths] = createSignal<string[]>([])
  const [previewRef, setPreviewRef] = createSignal<
    ReturnType<typeof useModelPreviewPanel>['exposed'] | null
  >(null)
  const [modelTexturePanelRef, setModelTexturePanelRef] = createSignal<{
    viewportRef: HTMLElement | null
  } | null>(null)
  const [outlinerTreeRef, setOutlinerTreeRef] = createSignal<{ focusFilter(): void } | null>(null)
  const [uvPxPerTexel, setUvPxPerTexel] = createSignal(DEFAULT_UV_PX_PER_TEXEL)
  /** Viewport HUD state mirrored from the viewer. */
  const [cameraQuaternion, setCameraQuaternion] = createSignal<[number, number, number, number]>([
    0, 0, 0, 1
  ])
  const [hoveredElement, setHoveredElement] = createSignal<{
    bone: string
    cube: number | null
    locator?: string | null
  } | null>(null)
  /** Timeline presentation: dope sheet (keys per bone/channel) or curves. */
  const [timelineView, writeTimelineView] = createSignal(storedModelView.timelineView)
  const restoredSidePanel = storedModelView.sidePanel
  const [studioFocus, writeFocus] = createSignal<StudioFocus>(
    restoredSidePanel === 'animate' ? 'motion' : restoredSidePanel === 'texture' ? 'look' : 'model'
  )
  const sidePanel = createMemo<ModelSidePanel>(() =>
    studioFocus() === 'motion' ? 'animate' : studioFocus() === 'look' ? 'texture' : 'none'
  )
  const selection = useModelSelectionState({
    restored: storedModelView,
    document,
    sidePanel,
    isElementLocked,
    emitState,
    getPreview: previewRef,
    persistModelViewState
  })

  function writeModelViewState() {
    if (!sessionViewState()) return
    runtime.updateViewState(draft => {
      draft.modelView = {
        ...storedRecord(draft.modelView),
        tool: selection.tool(),
        cameraView: selection.cameraView(),
        viewport: { ...selection.viewport() },
        sidePanel: sidePanel(),
        snap: selection.snap(),
        selectedFace: selection.selectedFace(),
        texturePath: texturePath(),
        expandedBones: { ...selection.expandedBones() },
        hiddenBones: { ...selection.hiddenBones() },
        selectedAnimation: animation().clips.selectedAnimation,
        animateTime: animation().clock.animateTime(),
        timelineView: timelineView()
      } satisfies ModelView
    })
  }

  let isPersisting = false
  /** Read the settings together after the command's signal writes have settled. */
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

  function persistLayout() {
    if (document()) persistModelViewState()
  }

  const modelPanelLayout = runtime.panels(MODEL_PANEL_DESCRIPTORS, {
    // The dock comes back with what it shows, the keys of a clip, unless it was closed.
    restore: saved => {
      const dock = restoredSidePanel === 'animate' && saved.open?.dock !== false
      return { ...saved, open: { ...saved.open, dock } }
    },
    // A clip's keys and a controller's states belong to what the inspector is on:
    // the dock closes and comes back with it.
    onTransition: ({ id, visible }) => {
      const focus = untrack(studioFocus)
      if (id === 'inspector' && (focus === 'motion' || focus === 'behaviour'))
        modelPanelLayout.setOpen('dock', visible)
    },
    // The tab bar shows whether Parts is collapsed.
    onChange: () => emitState()
  })
  const outlinerCollapsed = createMemo(() => modelPanelLayout.state.collapsed.parts ?? false)

  function setStudioFocus(next: StudioFocus) {
    const previous = untrack(studioFocus)
    if (next === previous) return
    writeFocus(next)
    modelPanelLayout.setOpen('dock', next === 'motion' || next === 'behaviour')
    if (next === 'motion') selection.writeTool('select')
    if (previous === 'motion') animation().transport.stopSelectedAnimation()
    persistLayout()
    emitState()
  }

  return {
    modelClipboard,
    setModelClipboard,
    keyframeClipboard,
    setKeyframeClipboard,
    modelResource,
    modelIssueError,
    modelSourceConflict,
    resolveModelSourceConflict,
    storedModelView,
    document,
    setDocument,
    loading,
    setLoading,
    lockedElements,
    setLockedElements,
    texturePath,
    setTexturePath,
    texturePaths,
    setTexturePaths,
    previewRef,
    setPreviewRef,
    modelTexturePanelRef,
    setModelTexturePanelRef,
    outlinerTreeRef,
    setOutlinerTreeRef,
    uvPxPerTexel,
    setUvPxPerTexel,
    cameraQuaternion,
    setCameraQuaternion,
    hoveredElement,
    setHoveredElement,
    timelineView,
    writeTimelineView,
    modelPanelLayout,
    persistLayout,
    selection,
    sidePanel,
    persistModelViewState,
    writeModelViewState,
    studioFocus,
    setStudioFocus,
    outlinerCollapsed
  }
}
export type ModelEditState = ReturnType<typeof createModelEditState>

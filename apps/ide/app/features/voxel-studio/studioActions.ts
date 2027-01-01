import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import { editorPanelsOf } from '~/workbench/editorPanels/editorPanelLayoutCache'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import type { PaneCommands } from '~/workbench/editor/editorRegistry'
import { STUDIO_KEYBINDS } from './studioKeybinds'
import type { EditorAction, EditorActionGroup } from '~/workbench/editor/editorActions'
import type { EditorPanelActionState } from '~/workbench/editorPanels/editorPanels'
import { VOXEL_STUDIO_PANELS } from './studioPanels'
import {
  studioToolOf,
  STUDIO_TOOLS,
  needsEditableSource,
  type StudioToolId
} from './studioToolList'
import type { CameraView } from './engine/studioTypes'

type VoxelStudioActionState = {
  panels?: EditorPanelActionState
  tool: StudioToolId
  editable: boolean
  /** Structures only. */
  layer?: 'primary' | 'secondary'
  /** Inspection-only documents (jigsaw previews) have no building tools. */
  inspectOnly?: boolean
}

export function voxelActionAdapter(
  namespace: 'world' | 'structure'
): EditorActionAdapter<VoxelStudioActionState> {
  const getState: EditorActionAdapter<VoxelStudioActionState>['getState'] = (
    viewState,
    session
  ) => {
    const panels = editorPanelsOf(viewState)
    const tool = studioToolOf(viewState)
    const tab = session?.tab
    if (namespace === 'world') return { panels, tool, editable: tab?.kind === 'world' }
    return {
      panels,
      tool,
      layer: viewState.selectedLayer === 'secondary' ? 'secondary' : 'primary',
      editable: tab?.kind === 'structure' && tab.mode === 'edit',
      inspectOnly: tab?.kind === 'structure' && !/\.mcstructure$/i.test(tab.path)
    }
  }
  return {
    getState,
    writeState(viewState, state) {
      if (namespace === 'structure') viewState.selectedLayer = state.layer
    },
    createGroups: (context, state) =>
      markGroupsRequiresEditorFocus([
        ...createRuntimeLocalActionGroups(context),
        ...createVoxelStudioActions(namespace, state, context.pane ?? null)
      ]),
    createSettingsGroups: () => createVoxelStudioActions(namespace, getState({}), null)
  }
}

const VIEWS: Array<{ id: CameraView; title: string; icon: string }> = [
  { id: 'perspective', title: '3D view', icon: 'i-lucide-box' },
  { id: 'top', title: 'Top view', icon: 'i-lucide-square' },
  { id: 'front', title: 'Front view', icon: 'i-lucide-rectangle-vertical' },
  { id: 'side', title: 'Side view', icon: 'i-lucide-rectangle-horizontal' }
]

/**
 * Tab bar, command palette and keybinding entries for the voxel studios.
 * Tools and framing live here so their keys can be rebound; keys fire only
 * while the studio's editor group has focus.
 */
export function createVoxelStudioActions(
  namespace: 'world' | 'structure',
  state: VoxelStudioActionState | null,
  pane: PaneCommands | null
): EditorActionGroup[] {
  const category = namespace === 'world' ? 'World' : 'Structure'
  const voxel = () => pane?.()?.capabilities?.voxel
  const run = (invoke: () => void) => (pane ? () => invoke() : undefined)
  // Live state comes from the pane so the bar updates without new actions.
  const activeTool = () => voxel()?.tool?.() ?? state?.tool
  const activeView = () => voxel()?.view?.() ?? 'perspective'
  const editable = () => voxel()?.editable?.() ?? state?.editable ?? false

  const tools: EditorAction[] = STUDIO_TOOLS.map(tool => ({
    id: `${namespace}.tool.${tool.id}`,
    keybindId: `voxel.tool.${tool.id}`,
    title: tool.label,
    tooltip: `${tool.label} — ${tool.description}`,
    icon: tool.icon,
    category,
    defaultKeybind: { key: tool.key.toLowerCase() },
    requiresEditorFocus: true,
    // Tools live on the viewport tool rail; they stay commands with shortcuts.
    surfaces: { tabBar: false },
    control: 'toggle',
    pressed: () => activeTool() === tool.id,
    disabled: () => !editable() && needsEditableSource(tool.id),
    run: run(() => {
      voxel()?.setTool?.(tool.id)
      voxel()?.focusViewport?.()
    })
  }))

  const viewActions: EditorAction[] = VIEWS.map(view => ({
    id: `${namespace}.view.${view.id}`,
    keybindId: `voxel.view.${view.id}`,
    title: view.title,
    icon: view.icon,
    category,
    control: 'toggle',
    pressed: () => activeView() === view.id,
    run: run(() => voxel()?.setView?.(view.id))
  }))

  const camera: EditorAction[] = [
    {
      id: `${namespace}.view`,
      title: () => VIEWS.find(view => view.id === activeView())?.title ?? '3D view',
      tooltip: 'Camera view',
      icon: () => VIEWS.find(view => view.id === activeView())?.icon ?? 'i-lucide-box',
      category,
      // The viewport's camera bar owns view, framing and grid; they stay commands with keys.
      surfaces: { command: false, tabBar: false },
      submenu: () => [{ id: `${namespace}.views`, actions: viewActions }]
    },
    {
      id: `${namespace}.frameSelection`,
      keybindId: 'voxel.frameSelection',
      title: 'Frame selection',
      tooltip: 'Frame the selection or the block under the pointer',
      icon: 'i-lucide-scan-search',
      category,
      defaultKeybind: STUDIO_KEYBINDS.frameSelection,
      requiresEditorFocus: true,
      surfaces: { tabBar: false },
      run: run(() => voxel()?.frameSelection?.())
    },
    {
      id: `${namespace}.frame`,
      keybindId: 'voxel.frameAll',
      title: 'Frame everything',
      icon: 'i-lucide-maximize',
      category,
      defaultKeybind: STUDIO_KEYBINDS.frameAll,
      requiresEditorFocus: true,
      surfaces: { tabBar: false },
      run: run(() => voxel()?.frame?.())
    },
    {
      id: `${namespace}.grid`,
      keybindId: 'voxel.grid',
      title: 'Grid',
      tooltip: 'Show or hide the build grid',
      icon: 'i-lucide-grid-3x3',
      category,
      control: 'toggle',
      pressed: () => voxel()?.grid?.() ?? true,
      surfaces: { tabBar: false },
      run: run(() => voxel()?.toggleGrid?.())
    },
    {
      id: `${namespace}.blocks`,
      title: 'Blocks',
      tooltip: 'Browse blocks',
      icon: 'i-lucide-boxes',
      category,
      // The panel has its own toggle on the studio's edge.
      surfaces: { tabBar: false },
      run: run(() => voxel()?.openBlocks?.())
    }
  ]

  const inspectOnly = state?.inspectOnly ?? false
  const layers: EditorAction[] =
    namespace === 'structure' && !inspectOnly
      ? (['primary', 'secondary'] as const).map(layer => ({
          id: `structure.layer.${layer}`,
          title: layer === 'primary' ? 'Main layer' : 'Water layer',
          icon: layer === 'primary' ? 'i-lucide-square' : 'i-lucide-layers-2',
          category,
          surfaces: { tabBar: false },
          control: 'toggle',
          pressed: () => (voxel()?.layer?.() ?? state?.layer ?? 'primary') === layer,
          run: run(() => voxel()?.selectLayer?.(layer))
        }))
      : []

  const viewGroup = inspectOnly
    ? camera.filter(action => action.id !== `${namespace}.blocks`)
    : camera
  return [
    ...(inspectOnly
      ? []
      : [
          {
            id: `${namespace}.tools`,
            label: 'Tools',
            displayMode: 'compact' as const,
            actions: tools
          }
        ]),
    {
      id: `${namespace}.camera`,
      label: 'View',
      displayMode: 'compact',
      placement: 'end',
      actions: [...viewGroup, ...layers]
    },
    {
      ...VOXEL_STUDIO_PANELS[inspectOnly ? 'jigsaw' : namespace].actionGroup(state?.panels, pane),
      placement: 'end'
    }
  ]
}

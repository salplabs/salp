import type { PaneCommands } from '~/workbench/editor/editorRegistry'
import { MODEL_KEYBINDS } from './modelKeybinds'
import type { EditorAction, EditorActionGroup } from '~/workbench/editor/editorActions'
import {
  createEditorPanelActionGroup,
  type EditorPanelActionState
} from '~/workbench/editorPanels/editorPanels'
import { MODEL_PANEL_DESCRIPTORS } from './modelPanels'
import { type ModelCameraView, type ModelViewportSettings } from './runtime/modelViewSettings'

export type ModelEditActionState = {
  tool: 'select' | 'move' | 'rotate' | 'scale' | 'pivot'
  panel: 'none' | 'texture' | 'animate'
  outlinerCollapsed: boolean
  panels?: EditorPanelActionState
  snap: boolean
  hasSelection?: boolean
  canAddToBone?: boolean
  selectionKind?: 'cube' | 'bone' | 'locator' | null
  selectionCount?: number
  canPaste?: boolean
  cameraView?: ModelCameraView
  viewport?: ModelViewportSettings
  texturePath?: string | null
  animate?: {
    animationIds: string[]
    selectedAnimation: string | null
    playingIds?: string[]
    playing: boolean
    time: number
    length: number
  } | null
}

export function createModelEditorActions(
  state: ModelEditActionState | null,
  model: PaneCommands | null
): EditorActionGroup[] {
  const toolAction = (
    id: string,
    title: string,
    icon: string,
    tool: ModelEditActionState['tool'] | 'texture' | 'animate',
    key?: string
  ): EditorAction => ({
    id,
    title: () => (tool === 'texture' ? 'Texture' : tool === 'animate' ? 'Animate' : title),
    icon,
    tooltip: () => (tool === 'texture' ? 'Texture' : tool === 'animate' ? 'Animate' : title),
    category: 'Model Studio',
    defaultKeybind: key ? { key } : undefined,
    control: 'toggle',
    pressed: () =>
      tool === 'texture' || tool === 'animate' ? state?.panel === tool : state?.tool === tool,
    run: model ? () => model()?.capabilities?.model?.setTool?.(tool) : undefined
  })

  /** Capabilities attach after the pane mounts, so resolve them at run time. */
  const capability = () => model?.()?.capabilities?.model
  const editing = () => state?.panel !== 'animate'

  const viewAction = (
    view: Exclude<ModelCameraView, 'side'>,
    title: string,
    icon: string,
    keybind: { key: string; alt?: boolean }
  ): EditorAction => ({
    id: `model.camera.${view}`,
    title,
    icon,
    category: 'Model Studio',
    defaultKeybind: keybind,
    control: 'toggle',
    pressed: () =>
      (state?.cameraView === 'side' ? 'right' : (state?.cameraView ?? 'perspective')) === view,
    run: model ? () => capability()?.setCameraView?.(view) : undefined
  })

  const perspectiveAction: EditorAction = {
    id: 'model.camera.view',
    title: 'Camera view',
    icon: 'i-lucide-camera',
    tooltip: 'Camera view',
    category: 'Model Studio',
    run: model ? () => capability()?.setCameraView?.('perspective') : undefined,
    submenu: () => [
      {
        id: 'model.camera.views',
        actions: [
          viewAction('perspective', 'Perspective', 'i-lucide-box', { key: '0' }),
          viewAction('front', 'Front', 'i-lucide-square', { key: '1' }),
          viewAction('back', 'Back', 'i-lucide-square-dashed', { key: '1', alt: true }),
          viewAction('right', 'Right', 'i-lucide-panel-right', { key: '3' }),
          viewAction('left', 'Left', 'i-lucide-panel-left', { key: '3', alt: true }),
          viewAction('top', 'Top', 'i-lucide-panel-top', { key: '7' }),
          viewAction('bottom', 'Bottom', 'i-lucide-panel-bottom', { key: '7', alt: true })
        ]
      },
      {
        id: 'model.camera.options',
        actions: [
          {
            id: 'model.camera.toggleProjection',
            title: () =>
              state?.viewport?.projection === 'orthographic'
                ? 'Switch to perspective'
                : 'Switch to orthographic',
            icon: 'i-lucide-scan-eye',
            category: 'Model Studio',
            defaultKeybind: { key: '5' },
            control: 'toggle',
            pressed: () => state?.viewport?.projection === 'orthographic',
            run: model ? () => capability()?.toggleProjection?.() : undefined
          },
          {
            id: 'model.camera.frameAll',
            title: 'Frame all',
            icon: 'i-lucide-maximize',
            category: 'Model Studio',
            defaultKeybind: { key: 'home' },
            run: model ? () => capability()?.frameAll?.() : undefined
          },
          {
            id: 'model.view.wireframe',
            title: 'Wireframe',
            icon: 'i-lucide-box-select',
            category: 'Model Studio',
            control: 'toggle',
            pressed: () => !!state?.viewport?.wireframe,
            run: model
              ? () => capability()?.updateViewport?.({ wireframe: !state?.viewport?.wireframe })
              : undefined
          },
          {
            id: 'model.view.grid',
            title: 'Ground grid',
            icon: 'i-lucide-grid-3x3',
            category: 'Model Studio',
            control: 'toggle',
            pressed: () => state?.viewport?.grid !== false,
            run: model
              ? () => capability()?.updateViewport?.({ grid: state?.viewport?.grid === false })
              : undefined
          },
          {
            id: 'model.view.transformSpace',
            title: () =>
              state?.viewport?.transformSpace === 'world'
                ? 'Gizmo: use local axes'
                : 'Gizmo: use world axes',
            icon: 'i-lucide-globe',
            category: 'Model Studio',
            control: 'toggle',
            pressed: () => state?.viewport?.transformSpace === 'world',
            run: model
              ? () =>
                  capability()?.updateViewport?.({
                    transformSpace: state?.viewport?.transformSpace === 'world' ? 'local' : 'world'
                  })
              : undefined
          }
        ]
      }
    ]
  }

  const structureActions: EditorAction[] = [
    {
      id: 'model.addBone',
      title: 'Add bone',
      icon: 'i-lucide-bone',
      category: 'Model Studio',
      run: model ? () => model()?.capabilities?.model?.addBone?.() : undefined
    },
    {
      id: 'model.addCube',
      title: 'Add cube',
      icon: 'i-lucide-box',
      category: 'Model Studio',
      disabled: () => !state?.canAddToBone,
      run: model ? () => model()?.capabilities?.model?.addCube?.() : undefined
    },
    {
      id: 'model.addLocator',
      title: 'Add locator',
      icon: 'i-lucide-crosshair',
      category: 'Model Studio',
      disabled: () => !state?.canAddToBone,
      run: model ? () => model()?.capabilities?.model?.addLocator?.() : undefined
    },
    {
      id: 'model.duplicateCube',
      title: () =>
        state?.selectionKind === 'bone'
          ? 'Duplicate bone'
          : state?.selectionKind === 'locator'
            ? 'Duplicate locator'
            : 'Duplicate cube',
      icon: 'i-lucide-copy-plus',
      category: 'Model Studio',
      surfaces: { tabBar: false },
      defaultKeybind: MODEL_KEYBINDS.duplicate,
      disabled: () => !state?.hasSelection || !editing(),
      run: model ? () => capability()?.duplicateSelection?.() : undefined
    },
    {
      id: 'model.addChildBone',
      title: 'Add child bone',
      icon: 'i-lucide-bone',
      category: 'Model Studio',
      surfaces: { tabBar: false },
      disabled: () => !state?.canAddToBone || !editing(),
      run: model ? () => capability()?.addChildBone?.() : undefined
    },
    {
      id: 'model.groupSelection',
      title: 'Group into new bone',
      icon: 'i-lucide-group',
      category: 'Model Studio',
      surfaces: { tabBar: false },
      defaultKeybind: { key: 'g', primary: true },
      disabled: () =>
        !editing() || (state?.selectionKind !== 'cube' && state?.selectionKind !== 'bone'),
      run: model ? () => capability()?.groupSelection?.() : undefined
    },
    {
      id: 'model.hideSelection',
      title: 'Toggle visibility of selection',
      icon: 'i-lucide-eye-off',
      category: 'Model Studio',
      surfaces: { tabBar: false },
      defaultKeybind: { key: 'h' },
      disabled: () => !state?.hasSelection,
      run: model ? () => capability()?.hideSelection?.() : undefined
    },
    {
      id: 'model.showAllBones',
      title: 'Show all bones',
      icon: 'i-lucide-eye',
      category: 'Model Studio',
      surfaces: { tabBar: false },
      defaultKeybind: { key: 'h', alt: true },
      run: model ? () => capability()?.showAllBones?.() : undefined
    },
    {
      id: 'model.findInOutliner',
      title: 'Filter outliner',
      icon: 'i-lucide-search',
      category: 'Model Studio',
      surfaces: { tabBar: false },
      defaultKeybind: { key: 'f', primary: true },
      run: model ? () => capability()?.focusOutlinerFilter?.() : undefined
    },
    {
      id: 'model.deleteSelection',
      title: () => {
        if (state?.panel === 'animate') return 'Delete keyframe'
        const count = state?.selectionCount ?? 1
        if (state?.selectionKind === 'locator') return 'Delete locator'
        if (state?.selectionKind === 'cube')
          return count > 1 ? `Delete ${count} cubes` : 'Delete cube'
        return count > 1 ? `Delete ${count} bones` : 'Delete bone'
      },
      icon: 'i-lucide-trash-2',
      category: 'Model Studio',
      surfaces: { tabBar: false },
      defaultKeybind: { key: 'delete' },
      disabled: () => !state?.hasSelection,
      run: model ? () => model()?.capabilities?.model?.deleteSelection?.() : undefined
    }
  ]
  const modelPanelActionState = {
    sizes: { parts: 260, inspector: 300, dock: 280 },
    collapsed: { parts: state?.outlinerCollapsed ?? false, inspector: false, dock: false },
    open: { parts: true, inspector: false, dock: state?.panel === 'animate' },
    activeMobileTab: null
  }
  const panelActionGroup = createEditorPanelActionGroup(
    MODEL_PANEL_DESCRIPTORS,
    modelPanelActionState,
    {
      category: 'Model Studio',
      namespace: 'model',
      controller: model ? () => model()?.panels : undefined,
      getState: () => state?.panels ?? modelPanelActionState
    }
  )
  const panelActions: EditorAction[] = [
    ...panelActionGroup.actions,
    {
      id: 'model.animate.togglePlayback',
      control: 'toggle',
      pressed: () => !!state?.animate?.playing,
      title: () => {
        const animate = state?.animate
        if (animate?.playing) return 'Pause animation'
        const selected = animate?.selectedAnimation
        return selected && animate?.playingIds?.includes(selected)
          ? 'Resume animation'
          : 'Play animation'
      },
      icon: () => (state?.animate?.playing ? 'i-lucide-pause' : 'i-lucide-play'),
      tooltip: () => {
        const animate = state?.animate
        if (animate?.playing) return 'Pause animation'
        const selected = animate?.selectedAnimation
        return selected && animate?.playingIds?.includes(selected)
          ? 'Resume animation'
          : 'Play animation'
      },
      category: 'Model Studio',
      surfaces: { tabBar: false },
      defaultKeybind: { key: 'space' },
      disabled: () => state?.panel !== 'animate' || !state.animate?.selectedAnimation,
      run: model ? () => model()?.capabilities?.model?.toggleAnimatePlayback?.() : undefined
    },
    {
      id: 'model.animate.stop',
      title: 'Stop animation',
      icon: 'i-lucide-square',
      tooltip: 'Stop animation',
      category: 'Model Studio',
      surfaces: { tabBar: false },
      disabled: () => state?.panel !== 'animate' || !state.animate?.selectedAnimation,
      run: model ? () => model()?.capabilities?.model?.stopAnimatePlayback?.() : undefined
    },
    {
      id: 'model.animate.keyframe',
      title: 'Keyframe pose',
      icon: 'i-lucide-diamond-plus',
      category: 'Model Studio',
      surfaces: { tabBar: false },
      defaultKeybind: { key: 'k' },
      disabled: () => state?.panel !== 'animate' || !state.animate?.selectedAnimation,
      run: model ? () => model()?.capabilities?.model?.addAnimateKeyframe?.() : undefined
    }
  ]
  const positioningActions: EditorAction[] = [
    toolAction('model.tool.select', 'Select', 'i-lucide-mouse-pointer-2', 'select', 's'),
    toolAction('model.tool.move', 'Move', 'i-lucide-move-3d', 'move', MODEL_KEYBINDS.move.key),
    toolAction(
      'model.tool.rotate',
      'Rotate',
      'i-lucide-rotate-3d',
      'rotate',
      MODEL_KEYBINDS.rotate.key
    ),
    toolAction('model.tool.scale', 'Scale', 'i-lucide-scaling', 'scale', MODEL_KEYBINDS.scale.key),
    toolAction('model.tool.pivot', 'Pivot', 'i-lucide-crosshair', 'pivot', 'p'),
    {
      id: 'model.toggleSnap',
      title: () => (state?.snap ? 'Disable snapping' : 'Enable snapping'),
      icon: 'i-lucide-magnet',
      category: 'Model Studio',
      control: 'toggle',
      pressed: () => !!state?.snap,
      run: model ? () => model()?.capabilities?.model?.setSnap?.(!state?.snap) : undefined
    },
    perspectiveAction,
    {
      id: 'model.focusSelection',
      title: 'Focus selection',
      icon: 'i-lucide-scan',
      category: 'Model Studio',
      defaultKeybind: { key: 'f' },
      disabled: () => !state?.hasSelection,
      run: model ? () => model()?.capabilities?.model?.focusSelection?.() : undefined
    }
  ]

  return [
    {
      id: 'model.structure',
      label: 'Model Studio',
      // Adding parts happens in Parts; these stay commands and shortcuts.
      actions: structureActions.map(action => ({
        ...action,
        surfaces: { ...action.surfaces, tabBar: false }
      }))
    },
    {
      // Tools, snap and camera live on the viewport's tool rail and view bar; they stay commands and shortcuts here.
      id: 'model.positioning',
      label: 'Model Studio',
      actions: positioningActions.map(action => ({
        ...action,
        surfaces: { ...action.surfaces, tabBar: false }
      }))
    },
    {
      id: 'model.panels',
      label: 'Model Studio',
      actions: panelActions,
      placement: 'end'
    }
  ]
}

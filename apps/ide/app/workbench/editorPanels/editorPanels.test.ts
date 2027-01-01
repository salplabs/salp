import { describe, expect, it } from 'vitest'
import {
  clampEditorPanelSize,
  createEditorPanelLayoutState,
  editorPanelToggleIcon,
  editorPanelCanCollapse,
  editorPanelDescriptorsForDesktop,
  editorPanelDescriptorsForMain,
  editorPanelShowsActionBarControl,
  editorPanelShowsRailControl,
  setEditorPanelCollapsed,
  setEditorPanelOpen,
  type EditorPanelActionState
} from '@salplabs/ui/editor-panel-model'
import {
  createEditorPanelActionGroup,
  type EditorPanelCommandTarget,
  type EditorPanelDescriptor
} from './editorPanels'
import { actionIsAvailable, resolveAction } from '~/shell/actions/actions'

const descriptors: readonly EditorPanelDescriptor[] = [
  {
    id: 'preview',
    label: 'Preview',
    placement: 'center',
    defaultSize: 0,
    minSize: 0,
    maxSize: 0,
    action: false,
    mobileOrder: 0
  },
  {
    id: 'left',
    label: 'Left',
    placement: 'left',
    defaultSize: 200,
    minSize: 100,
    maxSize: 400,
    collapsible: true,
    mobileOrder: 1
  },
  {
    id: 'right',
    label: 'Right',
    placement: 'right',
    defaultSize: 240,
    minSize: 120,
    maxSize: 500,
    collapsible: true,
    exclusiveGroup: 'side',
    mobileOrder: 2
  },
  {
    id: 'other',
    label: 'Other',
    placement: 'right',
    defaultSize: 240,
    minSize: 120,
    maxSize: 500,
    collapsible: true,
    exclusiveGroup: 'side',
    mobileOrder: 3
  },
  {
    id: 'bottom',
    label: 'Bottom',
    placement: 'bottom',
    defaultSize: 260,
    minSize: 160,
    maxSize: 520,
    collapsible: true,
    mobileOrder: 4
  }
]

const inlineDescriptors: readonly EditorPanelDescriptor[] = [
  {
    id: 'preview',
    label: 'Preview',
    placement: 'inline',
    defaultSize: 0,
    minSize: 0,
    maxSize: 0,
    flexible: true,
    desktopOrder: 2
  },
  {
    id: 'inspector',
    label: 'Inspector',
    placement: 'inline',
    defaultSize: 360,
    minSize: 300,
    maxSize: 560,
    desktopOrder: 1
  },
  {
    id: 'scenes',
    label: 'Scenes',
    placement: 'inline',
    defaultSize: 250,
    minSize: 200,
    maxSize: 420,
    desktopOrder: 0
  },
  {
    id: 'bottom',
    label: 'Bottom',
    placement: 'bottom',
    defaultSize: 260,
    minSize: 160,
    maxSize: 520
  }
]

describe('shared editor panels', () => {
  it('clamps restored and interactive sizes to descriptor bounds', () => {
    expect(clampEditorPanelSize(descriptors[1]!, 1)).toBe(100)
    expect(clampEditorPanelSize(descriptors[1]!, 999)).toBe(400)
    const state = createEditorPanelLayoutState(descriptors, { sizes: { left: 999 } })
    expect(state.sizes.left).toBe(400)
    expect(clampEditorPanelSize(descriptors[1]!, Number.NaN)).toBe(200)
  })

  it('orders inline desktop panels independently from declaration order', () => {
    expect(editorPanelDescriptorsForDesktop(inlineDescriptors).map(panel => panel.id)).toEqual([
      'scenes',
      'inspector',
      'preview'
    ])
    expect(editorPanelDescriptorsForMain(inlineDescriptors).map(panel => panel.id)).toEqual([
      'scenes',
      'inspector',
      'preview'
    ])
    expect(editorPanelDescriptorsForMain(descriptors).map(panel => panel.id)).toEqual([
      'left',
      'preview',
      'right',
      'other'
    ])

    const state = createEditorPanelLayoutState(inlineDescriptors, {
      sizes: { inspector: 1, preview: 420 }
    })
    expect(state.sizes.inspector).toBe(300)
    expect(state.sizes.preview).toBe(0)
  })

  it('keeps exclusive groups scoped and preserves independent panels', () => {
    const state = createEditorPanelLayoutState(descriptors, {
      open: { left: true, right: true, other: false, bottom: true }
    })
    setEditorPanelOpen(state, descriptors, 'right', false)
    setEditorPanelOpen(state, descriptors, 'other', true)
    expect(state.open.left).toBe(true)
    expect(state.open.bottom).toBe(true)
    expect(state.open.right).toBe(false)
    expect(state.collapsed.other).toBe(false)
  })

  it('opens, closes, and collapses child panels with their parent', () => {
    const parented: readonly EditorPanelDescriptor[] = [
      {
        id: 'animate',
        label: 'Animate',
        placement: 'right',
        defaultSize: 240,
        minSize: 120,
        maxSize: 500,
        collapsible: true,
        exclusiveGroup: 'mode',
        defaultOpen: false
      },
      {
        id: 'texture',
        label: 'Texture',
        placement: 'right',
        defaultSize: 240,
        minSize: 120,
        maxSize: 500,
        collapsible: true,
        exclusiveGroup: 'mode',
        defaultOpen: true
      },
      {
        id: 'timeline',
        label: 'Timeline',
        placement: 'bottom',
        defaultSize: 260,
        minSize: 160,
        maxSize: 520,
        collapsible: true,
        parentId: 'animate',
        defaultOpen: false
      }
    ]
    const state = createEditorPanelLayoutState(parented)
    const restoredOpenState = createEditorPanelLayoutState(parented, {
      open: { animate: true, texture: false }
    })
    expect(restoredOpenState.open.timeline).toBe(true)

    setEditorPanelOpen(state, parented, 'animate', true)
    expect(state.open).toMatchObject({ animate: true, texture: false, timeline: true })

    setEditorPanelCollapsed(state, parented, 'animate', true)
    expect(state.collapsed).toMatchObject({ animate: true, timeline: true })
    expect(editorPanelCanCollapse(parented[2]!)).toBe(false)
    setEditorPanelCollapsed(state, parented, 'animate', false)
    setEditorPanelCollapsed(state, parented, 'timeline', true)
    expect(state.collapsed.timeline).toBe(false)

    setEditorPanelOpen(state, parented, 'timeline', true)
    expect(state.open).toMatchObject({ animate: true, texture: false, timeline: true })
    expect(state.collapsed).toMatchObject({ animate: false, timeline: false })

    setEditorPanelOpen(state, parented, 'texture', true)
    expect(state.open).toMatchObject({ animate: false, texture: true, timeline: false })
  })

  it('starts mobile selection from the ordered descriptor list', () => {
    expect(createEditorPanelLayoutState(descriptors).activeMobileTab).toBe('preview')
    expect(
      createEditorPanelLayoutState(descriptors, { activeMobileTab: 'bottom' }).activeMobileTab
    ).toBe('bottom')
  })

  it('generates right-aligned actions from descriptors', () => {
    const child = { ...descriptors[4]!, id: 'child', parentId: 'right' }
    const group = createEditorPanelActionGroup(descriptors, {
      sizes: {},
      collapsed: { left: false, right: true },
      open: { left: true, right: true },
      activeMobileTab: 'left'
    })
    expect(group.placement).toBe('end')
    expect(group.actions.map(action => action.id)).toEqual([
      'editor.panel.left',
      'editor.panel.right',
      'editor.panel.other',
      'editor.panel.bottom'
    ])
    expect(group.actions[0]!.title).toBe('Left')
    expect(group.actions[1]!.title).toBe('Right')
    expect(group.actions[0]!.tooltip).toBe('Left')
    const withChild = createEditorPanelActionGroup([...descriptors, child], {
      sizes: {},
      collapsed: {},
      open: {},
      activeMobileTab: null
    })
    expect(
      withChild.actions.find(action => action.id === 'editor.panel.child')?.surfaces?.tabBar
    ).toBe(false)
    expect(editorPanelShowsRailControl(child)).toBe(false)
  })

  it('defaults controls to the tab action bar and supports rail opt-in', () => {
    expect(editorPanelShowsActionBarControl(descriptors[1]!)).toBe(true)
    expect(editorPanelShowsRailControl(descriptors[1]!)).toBe(false)
    const railPanel = { ...descriptors[1]!, location: 'activity-rail' as const }
    expect(editorPanelShowsActionBarControl(railPanel)).toBe(false)
    expect(editorPanelShowsRailControl(railPanel)).toBe(true)
  })

  it('uses panel identity icons in actions and a clear close icon in panel chrome', () => {
    const identified = [
      { ...descriptors[2]!, icon: 'i-lucide-clapperboard', defaultKeybind: { key: 'a' } }
    ]
    const group = createEditorPanelActionGroup(identified, {
      sizes: {},
      collapsed: { right: false },
      open: { right: true },
      activeMobileTab: null
    })
    expect(group.actions[0]!.icon).toBe('i-lucide-clapperboard')
    expect(group.actions[0]!.defaultKeybind).toEqual({ key: 'a' })
    expect(editorPanelToggleIcon('bottom', true)).toBe('i-lucide-x')
    expect(editorPanelToggleIcon('bottom', false)).toBe('i-lucide-panel-bottom-open')
    expect(editorPanelToggleIcon('inline', true)).toBe('i-lucide-x')
  })

  it('reads active state from live panel state when actions are retained', () => {
    let current: EditorPanelActionState = {
      sizes: {},
      collapsed: { left: false },
      open: { left: true },
      activeMobileTab: null
    }
    const group = createEditorPanelActionGroup(descriptors, current, {
      getState: () => current
    })
    const action = group.actions.find(entry => entry.id === 'editor.panel.left')!
    expect(action.control).toBe('toggle')
    const isActive = () =>
      typeof action.pressed === 'function' ? action.pressed() : (action.pressed ?? false)
    expect(isActive()).toBe(true)

    current = {
      ...current,
      collapsed: { left: true }
    }
    expect(isActive()).toBe(false)

    current = {
      ...current,
      collapsed: { left: false },
      open: { left: false }
    }
    expect(isActive()).toBe(false)
  })

  it('keeps late-bound panel controllers available until hasPanel rejects them', () => {
    const ctx = { hasProject: true, dirtyCount: 0 }
    const target: { current?: EditorPanelCommandTarget } = {}
    const group = createEditorPanelActionGroup(
      descriptors,
      {
        sizes: {},
        collapsed: {},
        open: { left: true },
        activeMobileTab: null
      },
      {
        namespace: 'model',
        controller: () => target.current
      }
    )
    const left = group.actions.find(entry => entry.id === 'model.panel.left')!
    const right = group.actions.find(entry => entry.id === 'model.panel.right')!

    expect(actionIsAvailable(left, ctx)).toBe(true)
    expect(resolveAction(left, ctx).disabled).toBe(false)

    const toggled: string[] = []
    target.current = {
      toggle: id => {
        toggled.push(id)
      },
      hasPanel: id => id === 'left'
    }
    expect(actionIsAvailable(left, ctx)).toBe(true)
    expect(actionIsAvailable(right, ctx)).toBe(false)
    expect(resolveAction(right, ctx).disabled).toBe(true)

    left.run?.(ctx)
    expect(toggled).toEqual(['left'])
  })

  it('hides panel toggles while the host shows the mobile tab bar', () => {
    const ctx = { hasProject: true, dirtyCount: 0 }
    const target: EditorPanelCommandTarget = { toggle: () => {}, mobile: false }
    const group = createEditorPanelActionGroup(
      descriptors,
      { sizes: {}, collapsed: {}, open: { left: true }, activeMobileTab: null },
      {
        namespace: 'model',
        controller: target
      }
    )
    const left = group.actions.find(entry => entry.id === 'model.panel.left')!
    expect(actionIsAvailable(left, ctx)).toBe(true)
    ;(target as { mobile: boolean }).mobile = true
    expect(actionIsAvailable(left, ctx)).toBe(false)
  })
})

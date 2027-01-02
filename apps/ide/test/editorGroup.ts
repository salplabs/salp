import { createRoot, mapArray } from 'solid-js'
import { vi } from 'vitest'
import type {
  EditorGroup,
  EditorSection,
  ShownTab,
  EditorWorkspace
} from '~/workbench/editor/group'
import type { FeatureMenu, FeatureMenuContent } from '~/workbench/tabs/featureMenu'
import { testModel } from './testState'

/** The values of a model's accessors. */
type Values<Model> = {
  [
    Key in keyof Model as Model[Key] extends () => unknown ? Key : never
  ]?: Model[Key] extends () => infer Value ? Value : never
}
export type TabValues = Values<ShownTab> & { id: string }
type SectionValues = {
  id: string
  group?: Values<NonNullable<ReturnType<EditorSection['group']>>> | null
  tabs: TabValues[]
}
export type GroupValues = Omit<Values<EditorGroup>, 'sections'> & {
  id: string
  sections?: SectionValues[]
  /** What the menu shows. */
  shown?: FeatureMenuContent | null
}
export type WorkspaceValues = { groups: GroupValues[]; widths?: string[] }

const TAB = {
  kind: undefined,
  title: '',
  path: '',
  icon: 'file',
  color: undefined,
  backIcon: undefined,
  preview: false,
  dirty: false,
  saving: false,
  status: null,
  selected: false,
  menu: false,
  collapsed: false,
  count: 1
}
const GROUP = {
  activeTabId: null,
  focused: true,
  canSplit: true,
  fontSize: 13,
  kind: 'unsupported',
  editor: 'file',
  pane: null,
  code: null,
  dropHint: null,
  lastFile: null,
  renaming: null,
  toolbar: [],
  controls: [],
  keepsToolbar: false,
  actionContext: { hasProject: true, dirtyCount: 0 }
}
const HEADER = { expanded: true, dirty: false, color: undefined }

const section = (values: SectionValues): EditorSection => {
  const tabs = values.tabs.map(tab =>
    testModel<ShownTab>(() => ({ ...TAB, label: tab.id, ...tab }), {}, ['id'])
  )
  const group =
    values.group && testModel<object>(() => ({ ...HEADER, count: tabs.length, ...values.group }))
  return { id: values.id, tabs: () => tabs, group: () => group } as unknown as EditorSection
}

/** The commands of a group, as mocks. */
export function editorGroupActions() {
  return {
    bind: vi.fn<EditorGroup['bind']>(() => () => undefined),
    focus: vi.fn<EditorGroup['focus']>(),
    split: vi.fn<EditorGroup['split']>(),
    select: vi.fn<EditorGroup['select']>(),
    pin: vi.fn<EditorGroup['pin']>(),
    close: vi.fn<EditorGroup['close']>(),
    toggleGroup: vi.fn<EditorGroup['toggleGroup']>(),
    onTabMouseDown: vi.fn<EditorGroup['onTabMouseDown']>(),
    onTabClick: vi.fn<EditorGroup['onTabClick']>(),
    onTabKeyDown: vi.fn<EditorGroup['onTabKeyDown']>(),
    onTabPointerDown: vi.fn<EditorGroup['onTabPointerDown']>(),
    openFile: vi.fn<EditorGroup['openFile']>(),
    rename: vi.fn<EditorGroup['rename']>(async () => {}),
    cancelRename: vi.fn<EditorGroup['cancelRename']>(),
    menu: featureMenuActions()
  }
}
export function featureMenuActions() {
  return {
    show: vi.fn<FeatureMenu['show']>(),
    close: vi.fn<FeatureMenu['close']>(),
    retry: vi.fn<FeatureMenu['retry']>(),
    setQuery: vi.fn<FeatureMenu['setQuery']>(),
    icon: vi.fn<FeatureMenu['icon']>(() => ({ icon: 'file' })),
    editors: vi.fn<FeatureMenu['editors']>(() => []),
    chooseGroup: vi.fn<FeatureMenu['chooseGroup']>(),
    selectGroup: vi.fn<FeatureMenu['selectGroup']>(),
    selectFile: vi.fn<FeatureMenu['selectFile']>(),
    addFile: vi.fn<FeatureMenu['addFile']>(),
    focusFile: vi.fn<FeatureMenu['focusFile']>(),
    detachFile: vi.fn<FeatureMenu['detachFile']>()
  }
}
export const testFeatureMenu = (
  shown: () => FeatureMenuContent | null,
  actions: Partial<ReturnType<typeof featureMenuActions>> = {}
) =>
  testModel<FeatureMenu>(() => ({ shown: shown() }), {
    ...actions,
    shownFor(tabId: string, group = false) {
      const menu = shown()
      return menu?.tabId === tabId && menu.group === group ? menu : null
    }
  })
export type EditorGroupActions = ReturnType<typeof editorGroupActions>

/** A group that shows these values. A test changes them through the store or signal it gives. */
export function testEditorGroup(
  values: () => GroupValues,
  actions: Partial<EditorGroupActions> = editorGroupActions()
): EditorGroup {
  const menu = testFeatureMenu(() => values().shown ?? null, actions.menu)
  return testModel<EditorGroup>(
    () => ({ ...GROUP, ...values(), sections: (values().sections ?? []).map(section) }),
    { ...actions, menu },
    ['id']
  )
}

/** The groups keep their commands while the values change, as the real ones do. */
export function testEditorWorkspace(
  values: () => WorkspaceValues,
  actions: {
    group?: Partial<EditorGroupActions>
    setLayout?: EditorWorkspace['setLayout']
    resetWidths?: EditorWorkspace['resetWidths']
  } = {}
): EditorWorkspace {
  const groups = createRoot(() =>
    mapArray(
      () => values().groups,
      group => testEditorGroup(group, actions.group),
      { keyed: group => group.id }
    )
  )
  return {
    groups,
    widths: () => values().widths ?? values().groups.map(() => `${100 / values().groups.length}%`),
    minSplitPercent: 15,
    setLayout: actions.setLayout ?? (() => {}),
    resetWidths: actions.resetWidths ?? (() => {})
  }
}

import { createSignal } from '@solidjs/signals'
import { toolbarRows } from '../editor/toolbarRows'
import type { EditorGroup, EditorSection, EditorTab, EditorWorkspace } from '../editor/group'

/**
 * The editor layout last shown for a project, kept small and synchronous so the
 * workbench can render its saved tabs while the project and workspace restore.
 * It is presentation only: tabs, documents and drafts restore from the
 * workspace recovery journal, which replaces this layout in place.
 */
export const RESTORE_PLAN_KEY = 'salp-workbench-restore-plan'
/** What shows of it, apart from the layout: it changes with every click and is a few bytes. */
export const RESTORE_SELECTION_KEY = 'salp-workbench-restore-selection'
/** Written by an earlier startup build; cleared on the next save. */
const RETIRED_KEYS = ['salp-shell-paint-snapshot']
const VERSION = 1
const MAX_TABS_PER_GROUP = 24
const MAX_GROUPS = 6

type RestorePlanTab = {
  id: string
  label: string
  title: string
  path: string
  icon: string
  color?: string
  kind?: string
}
type RestorePlanSection = {
  id: string
  group: { id: string; label: string; expanded: boolean; count: number; color?: string } | null
  tabs: RestorePlanTab[]
}
type RestorePlanGroup = {
  id: string
  sections: RestorePlanSection[]
}
/** What shows in a group, which changes with its active tab. */
type RestorePlanActive = {
  activeTabId: string | null
  /** What the active tab opens in, so that its code loads at once. */
  editor: string | null
  /** What takes room beside the tabs and under them. */
  canSplit: boolean
  toolbar: boolean
}
type WorkbenchRestoreLayout = {
  version: typeof VERSION
  projectId: string
  projectName: string
  widths: string[]
  groups: RestorePlanGroup[]
}
type WorkbenchRestoreSelection = {
  projectId: string
  focusedGroupId: string
  /** By group. */
  active: Record<string, RestorePlanActive>
}
export type WorkbenchRestorePlan = Omit<WorkbenchRestoreLayout, 'groups'> & {
  focusedGroupId: string
  groups: (RestorePlanGroup & RestorePlanActive)[]
}

type PlanStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function defaultStorage(): PlanStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' ? value.slice(0, max) : null

function readTab(value: unknown): RestorePlanTab | null {
  if (!value || typeof value !== 'object') return null
  const tab = value as Record<string, unknown>
  const id = text(tab.id, 512),
    label = text(tab.label, 200),
    path = text(tab.path, 1024),
    icon = text(tab.icon, 120)
  if (id === null || label === null || path === null || icon === null) return null
  return {
    id,
    label,
    title: text(tab.title, 1024) ?? label,
    path,
    icon,
    color: text(tab.color, 64) ?? undefined,
    kind: text(tab.kind, 64) ?? undefined
  }
}

function readSection(value: unknown): RestorePlanSection | null {
  if (!value || typeof value !== 'object') return null
  const section = value as Record<string, unknown>
  const id = text(section.id, 512)
  if (id === null || !Array.isArray(section.tabs)) return null
  const header = section.group as Record<string, unknown> | null | undefined
  const groupId = header && text(header.id, 512)
  return {
    id,
    group:
      header && groupId
        ? {
            id: groupId,
            label: text(header.label, 200) ?? '',
            expanded: header.expanded !== false,
            count: typeof header.count === 'number' ? header.count : 1,
            color: text(header.color, 64) ?? undefined
          }
        : null,
    tabs: section.tabs.flatMap(tab => readTab(tab) ?? [])
  }
}

const parseObject = (value: unknown) =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : null

function parse(raw: string | null): Record<string, unknown> | null {
  try {
    return raw ? parseObject(JSON.parse(raw)) : null
  } catch {
    return null
  }
}

/** Reads what was stored. An unexpected layout is discarded rather than repaired. */
export function parseRestorePlan(
  layout: string | null,
  selection: string | null = null
): WorkbenchRestorePlan | null {
  const value = parse(layout)
  if (value?.version !== VERSION) return null
  const projectId = text(value.projectId, 512),
    projectName = text(value.projectName, 200)
  if (!projectId || projectName === null || !Array.isArray(value.groups)) return null
  const selected = parse(selection)
  const isCurrent = selected?.projectId === projectId
  const active = isCurrent ? parseObject(selected.active) : null
  const groups = value.groups.slice(0, MAX_GROUPS).flatMap(entry => {
    const group = parseObject(entry)
    const id = text(group?.id, 512)
    if (!group || !id || !Array.isArray(group.sections)) return []
    const shown = parseObject(active?.[id])
    return [
      {
        id,
        activeTabId: text(shown?.activeTabId, 512),
        editor: text(shown?.editor, 64),
        canSplit: shown?.canSplit === true,
        toolbar: shown?.toolbar === true,
        sections: group.sections.flatMap(section => readSection(section) ?? [])
      }
    ]
  })
  return {
    version: VERSION,
    projectId,
    projectName,
    focusedGroupId: (isCurrent && text(selected.focusedGroupId, 512)) || (groups[0]?.id ?? ''),
    widths: Array.isArray(value.widths) ? value.widths.flatMap(width => text(width, 32) ?? []) : [],
    groups
  }
}

/** The saved plan for the project the workspace is about to restore, if any. */
export function loadRestorePlan(
  projectId: string | null,
  storage: PlanStorage | null = defaultStorage()
): WorkbenchRestorePlan | null {
  if (!projectId || !storage) return null
  try {
    const plan = parseRestorePlan(
      storage.getItem(RESTORE_PLAN_KEY),
      storage.getItem(RESTORE_SELECTION_KEY)
    )
    return plan?.projectId === projectId ? plan : null
  } catch {
    return null
  }
}

function write(storage: PlanStorage | null, change: (storage: PlanStorage) => void) {
  try {
    if (storage) change(storage)
  } catch {
    // Quota and private-storage failures only lose the restoring placeholder.
  }
}
export function saveRestoreLayout(layout: WorkbenchRestoreLayout, storage = defaultStorage()) {
  write(storage, target => {
    target.setItem(RESTORE_PLAN_KEY, JSON.stringify(layout))
    for (const key of RETIRED_KEYS) target.removeItem(key)
  })
}
export function saveRestoreSelection(
  selection: WorkbenchRestoreSelection,
  storage = defaultStorage()
) {
  write(storage, target => target.setItem(RESTORE_SELECTION_KEY, JSON.stringify(selection)))
}

/** Capture what the editor shows now; transient state (dirty, menus, drops) is left out. */
export function restoreLayoutOf(
  project: { id: string; name: string },
  editor: EditorWorkspace | null
): WorkbenchRestoreLayout {
  const groups = (editor?.groups() ?? []).slice(0, MAX_GROUPS).map(group => {
    let remaining = MAX_TABS_PER_GROUP
    const sections = group.sections().flatMap(section => {
      if (remaining <= 0) return []
      const tabs = section
        .tabs()
        .slice(0, remaining)
        .map(tab => ({
          id: tab.id,
          label: tab.label(),
          title: tab.title(),
          path: tab.path(),
          icon: tab.icon(),
          color: tab.color(),
          kind: tab.kind()
        }))
      remaining -= tabs.length
      const header = section.group()
      return {
        id: section.id,
        group: header && {
          id: header.id(),
          label: header.label(),
          expanded: header.expanded(),
          count: header.count(),
          color: header.color()
        },
        tabs
      }
    })
    return { id: group.id, sections }
  })
  return {
    version: VERSION,
    projectId: project.id,
    projectName: project.name,
    widths: editor ? editor.widths().slice(0, groups.length) : [],
    groups
  }
}

/** The part of the plan that a click on a tab changes. It reads no tab. */
export function restoreSelectionOf(
  project: { id: string },
  editor: EditorWorkspace | null
): WorkbenchRestoreSelection {
  const groups = (editor?.groups() ?? []).slice(0, MAX_GROUPS)
  return {
    projectId: project.id,
    focusedGroupId: groups.find(group => group.focused())?.id ?? groups[0]?.id ?? '',
    active: Object.fromEntries(
      groups.map(group => [
        group.id,
        {
          activeTabId: group.activeTabId(),
          editor: group.editor(),
          canSplit: group.canSplit(),
          toolbar: toolbarRows(group).length > 0 || group.controls().length > 0
        }
      ])
    )
  }
}

export function planHasTabs(plan: WorkbenchRestorePlan | null): boolean {
  return !!plan?.groups.some(group => group.sections.some(section => section.tabs.length))
}

export function editorHasTabs(editor: EditorWorkspace | null): boolean {
  return !!editor?.groups().some(group => group.sections().length)
}

const [no] = createSignal(false)
const [none] = createSignal(null)
const [empty] = createSignal<never[]>([])
const nothing = () => {}
/** Saved tabs do nothing until the restored editor takes their place. */
const RESTORING: Omit<
  EditorGroup,
  'id' | 'activeTabId' | 'focused' | 'sections' | 'canSplit' | 'keepsToolbar'
> = {
  binding: { elements: none, showPane: nothing, showCode: nothing, showStudios: nothing },
  focus: nothing,
  split: nothing,
  fontSize: () => 13,
  kind: () => 'restoring',
  editor: none,
  pane: none,
  studios: empty,
  code: none,
  renderer: () => undefined,
  bind: () => nothing,
  dropHint: none,
  select: nothing,
  pin: nothing,
  close: nothing,
  toggleGroup: nothing,
  onTabMouseDown: nothing,
  onTabClick: nothing,
  onTabKeyDown: nothing,
  onTabPointerDown: nothing,
  renaming: none,
  rename: async () => {},
  cancelRename: nothing,
  menu: null,
  toolbar: empty,
  controls: empty,
  actionContext: () => ({ hasProject: true, dirtyCount: 0 })
}

/** The saved layout as inert editor chrome: labelled tabs over a loading pane. */
export function restoringEditor(plan: WorkbenchRestorePlan): EditorWorkspace {
  const groups = plan.groups.map((group): EditorGroup => {
    const sections = group.sections.map(({ id, group: header, tabs }): EditorSection => {
      const shown = tabs.map((tab): EditorTab => ({
        id: tab.id,
        label: () => tab.label,
        kind: () => tab.kind,
        title: () => tab.title,
        path: () => tab.path,
        icon: () => tab.icon,
        color: () => tab.color,
        backIcon: () => undefined,
        preview: no,
        dirty: no,
        saving: no,
        status: none,
        selected: () => tab.id === group.activeTabId,
        menu: no,
        collapsed: no,
        count: () => 1
      }))
      const savedGroup = header && {
        id: () => header.id,
        label: () => header.label,
        expanded: () => header.expanded,
        count: () => header.count,
        dirty: no,
        color: () => header.color
      }
      return { id, group: () => savedGroup, tabs: () => shown }
    })
    return {
      ...RESTORING,
      id: group.id,
      activeTabId: () => group.activeTabId,
      focused: () => group.id === plan.focusedGroupId,
      canSplit: () => group.canSplit,
      keepsToolbar: () => group.toolbar,
      sections: () => sections
    }
  })
  const widths = plan.widths.length === groups.length ? plan.widths : []
  return {
    groups: () => groups,
    widths: () => widths,
    minSplitPercent: 15,
    setLayout: nothing,
    resetWidths: nothing
  }
}

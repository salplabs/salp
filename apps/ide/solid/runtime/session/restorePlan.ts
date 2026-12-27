import type {
  EditorGroupSnapshot,
  EditorTabSection,
  EditorWorkspaceSnapshot
} from '../../editor/contracts'

/**
 * The editor layout last shown for a project, kept small and synchronous so the
 * workbench can render its saved tabs while the project and workspace restore.
 * It is presentation only: tabs, documents and drafts restore from the
 * workspace recovery journal, which replaces this layout in place.
 */
export const RESTORE_PLAN_KEY = 'salp-workbench-restore-plan'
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
  activeTabId: string | null
  sections: RestorePlanSection[]
}
type WorkbenchRestorePlan = {
  version: typeof VERSION
  projectId: string
  projectName: string
  focusedGroupId: string
  widths: string[]
  groups: RestorePlanGroup[]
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

/** Parse a stored plan; anything unexpected is discarded rather than repaired. */
export function parseRestorePlan(raw: string | null): WorkbenchRestorePlan | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null
    if (!value || value.version !== VERSION) return null
    const projectId = text(value.projectId, 512),
      projectName = text(value.projectName, 200)
    if (!projectId || projectName === null || !Array.isArray(value.groups)) return null
    const groups = value.groups.slice(0, MAX_GROUPS).flatMap(entry => {
      if (!entry || typeof entry !== 'object') return []
      const group = entry as Record<string, unknown>
      const id = text(group.id, 512)
      if (!id || !Array.isArray(group.sections)) return []
      return [
        {
          id,
          activeTabId: text(group.activeTabId, 512),
          sections: group.sections.flatMap(section => readSection(section) ?? [])
        }
      ]
    })
    return {
      version: VERSION,
      projectId,
      projectName,
      focusedGroupId: text(value.focusedGroupId, 512) ?? groups[0]?.id ?? '',
      widths: Array.isArray(value.widths)
        ? value.widths.flatMap(width => text(width, 32) ?? [])
        : [],
      groups
    }
  } catch {
    return null
  }
}

/** The saved plan for the project the workspace is about to restore, if any. */
export function loadRestorePlan(
  projectId: string | null,
  storage: PlanStorage | null = defaultStorage()
): WorkbenchRestorePlan | null {
  if (!projectId || !storage) return null
  let raw: string | null = null
  try {
    raw = storage.getItem(RESTORE_PLAN_KEY)
  } catch {
    return null
  }
  const plan = parseRestorePlan(raw)
  return plan?.projectId === projectId ? plan : null
}

export function saveRestorePlan(
  plan: WorkbenchRestorePlan,
  storage: PlanStorage | null = defaultStorage()
): void {
  if (!storage) return
  try {
    storage.setItem(RESTORE_PLAN_KEY, JSON.stringify(plan))
    for (const key of RETIRED_KEYS) storage.removeItem(key)
  } catch {
    // Quota and private-storage failures only lose the restoring placeholder.
  }
}

/** Capture what the editor shows now; transient state (dirty, menus, drops) is left out. */
export function restorePlanFromEditor(
  project: { id: string; name: string },
  editor: EditorWorkspaceSnapshot | null
): WorkbenchRestorePlan {
  const groups = (editor?.groups ?? []).slice(0, MAX_GROUPS).map(group => {
    let remaining = MAX_TABS_PER_GROUP
    const sections = group.sections.flatMap(section => {
      if (remaining <= 0) return []
      const tabs = section.tabs.slice(0, remaining).map(tab => ({
        id: tab.id,
        label: tab.label,
        title: tab.title,
        path: tab.path,
        icon: tab.icon,
        color: tab.color,
        kind: tab.kind
      }))
      remaining -= tabs.length
      return [
        {
          id: section.id,
          group: section.group
            ? {
                id: section.group.id,
                label: section.group.label,
                expanded: section.group.expanded,
                count: section.group.count,
                color: section.group.color
              }
            : null,
          tabs
        }
      ]
    })
    return { id: group.id, activeTabId: group.activeTabId, sections }
  })
  return {
    version: VERSION,
    projectId: project.id,
    projectName: project.name,
    focusedGroupId: editor?.focusedGroupId ?? groups[0]?.id ?? '',
    widths: editor ? editor.widths.slice(0, groups.length) : [],
    groups
  }
}

export function planHasTabs(plan: WorkbenchRestorePlan | null): boolean {
  return !!plan?.groups.some(group => group.sections.some(section => section.tabs.length))
}

export function editorHasTabs(editor: EditorWorkspaceSnapshot | null): boolean {
  return !!editor?.groups.some(group => group.sections.some(section => section.tabs.length))
}

/** The saved layout as inert editor chrome: labelled tabs over a loading pane. */
export function restoringEditorSnapshot(plan: WorkbenchRestorePlan): EditorWorkspaceSnapshot {
  const groups = plan.groups.map((group): EditorGroupSnapshot => ({
    id: group.id,
    activeTabId: group.activeTabId,
    focused: group.id === plan.focusedGroupId,
    sections: group.sections.map((section): EditorTabSection => ({
      id: section.id,
      group: section.group ? { ...section.group, dirty: false } : null,
      tabs: section.tabs.map(tab => ({
        ...tab,
        preview: false,
        dirty: false,
        saving: false,
        status: null,
        selected: tab.id === group.activeTabId,
        menu: false,
        collapsed: false,
        count: 1
      }))
    })),
    canSplit: false,
    toolbar: [],
    controls: [],
    featureMenu: null,
    rename: null,
    dropHint: null,
    pane: 'restoring',
    paneKey: 'restoring',
    fontSize: 13
  }))
  return {
    groups,
    focusedGroupId: plan.focusedGroupId,
    widths: plan.widths.length === groups.length ? plan.widths : []
  }
}

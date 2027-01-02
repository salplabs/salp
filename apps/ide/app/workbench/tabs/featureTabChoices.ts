import { resolveFileIcon } from '~/project/packAppearance'
import { memberGroupCounts, type FeatureGroupView } from './featureGroups'
import { baseName } from '~/workbench/explorer/fileTree'
import { representedViewPaths, viewMatchesEditor } from '~/workbench/editor/featureViewMembership'
import { normalizeDocumentPath, sameDocumentPath } from '~/workbench/editor/documentIdentity'
import type { FeatureTabProject } from './featureTabProject'
import type { TabGroupRecord } from './tabGroups'
import type { TabDescriptions } from './tabs'
import type { EditorTab } from './editorTabs'
import type {
  FeatureTabEditorChoice,
  FeatureTabMenuGroup,
  FeatureTabMenuSection
} from '~/workbench/editor/featureTabMenuTypes'

export type FeatureTabList = {
  descriptions: TabDescriptions
  tabs(): readonly EditorTab[]
  activeTabId?(): string | null
  resolveFileIcon?: (path: string) => { icon: string; color?: string }
}

export function createFeatureTabChoices(
  project: FeatureTabProject | null,
  options: FeatureTabList,
  readGroupForTab: (id: string) => TabGroupRecord | undefined,
  anchored: (item: EditorTab) => FeatureGroupView | undefined
) {
  const { tabGroupMemberPath: path, tabIcon } = options.descriptions
  const available = (item: EditorTab) =>
    item.kind !== 'agent' && item.kind !== 'diff' && !!path(item)
  const workspaceTabs = () => project?.tabs?.() ?? options.tabs()
  /** Every path that a view stands for, in the form that `sameDocumentPath` compares. */
  const pathsOf = (item: EditorTab) =>
    new Set(
      representedViewPaths(options.descriptions, item, project?.representedPaths).map(
        normalizeDocumentPath
      )
    )
  /** The views that stand for each path, in the order of `items`. */
  const viewsByPath = (items: readonly EditorTab[]) => {
    const views = new Map<string, EditorTab[]>()
    for (const item of items)
      for (const path of pathsOf(item)) {
        const list = views.get(path)
        if (list) list.push(item)
        else views.set(path, [item])
      }
    return views
  }
  const dirty = (path: string) => project?.isDirty(path) ?? false
  const icon = (path: string, kind?: string) =>
    resolveFileIcon(path, project?.packRoots(), kind && kind !== 'file' ? kind : undefined)
  function appearance(item: EditorTab) {
    if (!available(item)) return undefined
    const memberPath = path(item)
    const named = (feature: FeatureGroupView | undefined) =>
      feature?.members.find(entry => sameDocumentPath(entry.path, memberPath))
    let member = named(anchored(item))
    for (const feature of project?.featuresAt(normalizeDocumentPath(memberPath)) ?? [])
      member ??= named(feature)
    if (!member) return undefined
    const resolved = icon(memberPath, member.kind)
    return resolved.fileTypeId ? resolved : undefined
  }
  function editors(memberPath: string, local: readonly EditorTab[]): FeatureTabEditorChoice[] {
    return (project?.editors?.(memberPath) ?? []).map(editor => ({
      ...editor,
      added: local.some(item => viewMatchesEditor(item, editor))
    }))
  }
  const groups = (candidates: readonly FeatureGroupView[]): FeatureTabMenuGroup[] =>
    candidates.map(feature => {
      const appearance = icon(feature.seedPath ?? '', feature.kind)
      return {
        id: feature.key,
        label: feature.label,
        description: `${feature.category} · ${feature.members.length} files`,
        path: feature.seedPath ?? undefined,
        icon: appearance.icon,
        color: appearance.color,
        dirty: feature.paths.some(dirty)
      }
    })
  function sections(
    active: EditorTab,
    feature: FeatureGroupView | undefined
  ): FeatureTabMenuSection[] {
    const currentTabId = options.activeTabId?.()
    const currentTab = options.activeTabId
      ? options.tabs().find(item => item.id === currentTabId)
      : active
    const currentPath = currentTab ? path(currentTab) : ''
    const record = readGroupForTab(active.id)
    const opened = record?.tabIds.flatMap(
      id => options.tabs().find(item => item.id === id) ?? []
    ) ?? [active]
    const openedViews = viewsByPath(opened)
    const openedAt = (memberPath: string) =>
      openedViews.get(normalizeDocumentPath(memberPath)) ?? []
    const featurePaths = new Set(feature?.paths.map(normalizeDocumentPath))
    const additional = opened.filter(
      item =>
        !featurePaths.has(normalizeDocumentPath(path(item))) || openedAt(path(item)).length > 1
    )
    const openTabs: FeatureTabMenuSection[] = additional.length
      ? [
          {
            id: 'open-tabs',
            label: 'Open Tabs',
            members: additional.map(item => {
              const memberPath = path(item)
              const fileIcon =
                appearance(item) ??
                options.resolveFileIcon?.(memberPath) ??
                (memberPath ? icon(memberPath) : { icon: tabIcon(item) })
              return {
                tabId: item.id,
                path: memberPath,
                label: item.title,
                description: memberPath,
                icon: fileIcon.icon,
                color: fileIcon.color,
                dirty: dirty(memberPath),
                current: item.id === currentTab?.id,
                added: true,
                editors: editors(memberPath, openedAt(memberPath))
              }
            })
          }
        ]
      : []
    if (!feature) {
      if (openTabs.length) return openTabs
      const fileIcon = options.resolveFileIcon?.(path(active)) ?? icon(path(active))
      return [
        {
          id: 'current',
          label: '',
          members: [
            {
              tabId: active.id,
              path: path(active),
              label: baseName(path(active)),
              description: path(active),
              icon: fileIcon.icon,
              color: fileIcon.color,
              dirty: dirty(path(active)),
              current: active.id === currentTab?.id,
              added: true,
              editors: editors(path(active), openedAt(path(active)))
            }
          ]
        }
      ]
    }
    const local = new Set(opened.map(item => item.id))
    const allViews = viewsByPath(
      workspaceTabs()
        .filter(available)
        .sort((a, b) => Number(local.has(b.id)) - Number(local.has(a.id)))
    )
    const result = new Map<string, FeatureTabMenuSection>()
    const { memberViews } = feature
    const counts = memberGroupCounts(memberViews)
    for (const member of feature.members) {
      // Distinct open views of one source remain explicit canonical choices under Open Tabs.
      const views = openedAt(member.path)
      if (views.length > 1) continue
      const view = memberViews.get(member.path)!
      const fileIcon = icon(member.path, member.kind)
      const repeated = (counts.get(view.group) ?? 0) > 1
      const retained = views[0]
      const existing = allViews.get(normalizeDocumentPath(member.path))?.[0]
      const section = result.get(view.group) ?? {
        id: view.group,
        label: repeated ? view.folderLabel : '',
        members: []
      }
      section.members.push({
        path: member.path,
        tabId: retained?.id,
        openedTabId: existing?.id,
        openedTabLabel: existing
          ? (readGroupForTab(existing.id)?.label ?? existing.title)
          : undefined,
        label: repeated
          ? baseName(member.path)
          : view.showFileName
            ? `${view.label} · ${baseName(member.path)}`
            : view.label,
        description: member.path,
        unavailable: project?.isMissing(member.path) ?? false,
        icon: fileIcon.icon,
        color: fileIcon.color,
        dirty: dirty(member.path),
        current:
          !!retained &&
          retained.id === currentTab?.id &&
          sameDocumentPath(member.path, currentPath),
        added: !!retained,
        editors: editors(member.path, views)
      })
      result.set(view.group, section)
    }
    return [...openTabs, ...result.values()]
  }

  return {
    available,
    path,
    workspaceTabs,
    pathsOf,
    viewsByPath,
    appearance,
    editors,
    groups,
    sections
  }
}

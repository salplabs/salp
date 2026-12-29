import {
  createEffect,
  createMemo,
  createSignal,
  getContext,
  getOwner,
  onCleanup,
  untrack
} from '@solidjs/signals'

import { resolveFileIcon } from '~/utils/packAppearance'
import type { FeatureGroupView } from '~/shared/featureGroups'
import { baseName } from '~/utils/fileTree'
import {
  representedViewPaths,
  viewRepresentsPath,
  viewMatchesEditor
} from './featureViewMembership'
import { normalizeDocumentPath, sameDocumentPath } from './documentIdentity'
import { FeatureTabProjectKey } from './featureTabProject'
import { tabGroupMemberPath, TabGroupsKey } from './tabGroups'
import type { IdeTab } from './ideTabs'
import type {
  FeatureTabEditorChoice,
  FeatureTabMenuGroup,
  FeatureTabMenuSection
} from './featureTabMenuTypes'
/** Picker navigation owns views locally; focusing an existing foreign view is explicit. */
export function useFeatureTabNavigation(options: {
  tabs(): IdeTab[]
  currentTabs?(): readonly IdeTab[]
  groupId(): string
  activeTabId?(): string | null
  resolveFileIcon?: (path: string) => { icon: string; color?: string }
}) {
  const project = getOwner() ? (getContext(FeatureTabProjectKey) ?? null) : null
  const state = getOwner() ? getContext(TabGroupsKey) : null
  /** Single navigation machine — popup fields are the phase (no mirrored shallow module). */
  let popup = {
    tabId: null as string | null,
    choosingGroup: true,
    browsingFeatures: true,
    featureKey: null as string | null,
    switchingTabId: null as string | null,
    batchAdding: false,
    error: null as string | null
  }
  const [readPopup, publishPopup] = createSignal(popup)
  const updatePopup = (edit: (next: typeof popup) => void) => {
    const next = { ...popup }
    edit(next)
    popup = next
    publishPopup(next)
  }
  const readGroupForTab = (id: string) =>
    state?.()
      .read()
      .groups.find(group => group.tabIds.includes(id))
  const readGroupKey = (id: string) =>
    readGroupForTab(id)?.featureKey ??
    state?.()
      .read()
      .contexts?.find(([tabId]) => tabId === id)?.[1].key ??
    null
  const openTabId = createMemo(() => readPopup().tabId)
  const choosingGroup = createMemo(() => readPopup().choosingGroup)
  const browsingFeatures = createMemo(() => readPopup().browsingFeatures)
  const openingFeatureKey = createMemo(() => readPopup().featureKey)
  const switchingTabId = createMemo(() => readPopup().switchingTabId)
  const batchAdding = createMemo(() => readPopup().batchAdding)
  const switchError = createMemo(() => readPopup().error)
  let openRequest = 0
  let switchRequest = 0
  let scopeGeneration = 0
  let pendingAdditions: Promise<void> = Promise.resolve()
  const tab = createMemo(() => options.tabs().find(item => item.id === openTabId()) ?? null)
  const currentTabs = options.currentTabs ?? options.tabs
  let openedTab: IdeTab | null = null
  const commandTab = () => currentTabs().find(item => item.id === popup.tabId) ?? null
  const commandCandidates = () => {
    const active = commandTab()
    return popup.browsingFeatures && active && available(active) ? featuresOf(active) : []
  }
  const commandSelected = () => {
    const active = commandTab()
    if (!popup.browsingFeatures || !active) return undefined
    const candidates = commandCandidates()
    return (
      features().find(feature => feature.key === popup.featureKey) ??
      anchored(active) ??
      (candidates.length === 1 ? candidates[0] : undefined)
    )
  }
  const path = (item: IdeTab) => tabGroupMemberPath(item)
  const represents = (item: IdeTab, memberPath: string) =>
    viewRepresentsPath(item, memberPath, project?.representedPaths)
  /** Every path that a view stands for, in the form that `sameDocumentPath` compares. */
  const pathsOf = (item: IdeTab) =>
    new Set(representedViewPaths(item, project?.representedPaths).map(normalizeDocumentPath))
  /** The views that stand for each path, in the order of `items`. */
  const viewsByPath = (items: readonly IdeTab[]) => {
    const views = new Map<string, IdeTab[]>()
    for (const item of items)
      for (const path of pathsOf(item)) {
        const list = views.get(path)
        if (list) list.push(item)
        else views.set(path, [item])
      }
    return views
  }
  const matchesView = (item: IdeTab, id: string, memberPath: string) =>
    item.id === id && (path(item) === memberPath || represents(item, memberPath))
  const sameTab = (left: IdeTab | null, right: IdeTab | null) => !!left && !!right && left === right
  const available = (item: IdeTab) => item.kind !== 'agent' && item.kind !== 'diff' && !!path(item)
  const canBrowse = (item: IdeTab) => available(item) || !!state?.().groupForTab(item.id)
  const workspaceTabs = () => project?.tabs?.() ?? options.tabs()
  const features = createMemo(() => project?.groups[0]() ?? [])
  const featuresByPath = createMemo(() => {
    const byPath = new Map<string, Set<FeatureGroupView>>()
    for (const feature of features())
      for (const path of feature.paths) {
        const key = normalizeDocumentPath(path)
        const list = byPath.get(key)
        if (list) list.add(feature)
        else byPath.set(key, new Set([feature]))
      }
    return byPath
  })
  const featuresOf = (item: IdeTab): readonly FeatureGroupView[] => {
    const found = new Set<FeatureGroupView>()
    for (const path of pathsOf(item))
      for (const feature of featuresByPath().get(path) ?? []) found.add(feature)
    return found.size > 1 ? features().filter(feature => found.has(feature)) : [...found]
  }
  const candidates = createMemo(() =>
    browsingFeatures() && tab() && available(tab()!) ? featuresOf(tab()!) : []
  )
  const anchored = (item: IdeTab): FeatureGroupView | undefined => {
    const key = available(item) ? state?.().groupKey(item.id) : null
    return key == null ? undefined : features().find(feature => feature.key === key)
  }
  const selected = createMemo(() => {
    const active = browsingFeatures() && tab()
    if (!active) return undefined
    const opening = openingFeatureKey()
    const anchor = readGroupKey(active.id)
    return (
      features().find(feature => feature.key === opening) ??
      features().find(feature => feature.key === anchor) ??
      (candidates().length === 1 ? candidates()[0] : undefined)
    )
  })
  const selectedGroupId = createMemo(() =>
    choosingGroup() && candidates().length > 1 ? null : (selected()?.key ?? null)
  )
  const dirty = (path: string) => project?.isDirty(path) ?? false
  const icon = (path: string, kind?: string) =>
    resolveFileIcon(path, project?.packRoots(), kind && kind !== 'file' ? kind : undefined)
  function appearance(item: IdeTab) {
    if (!available(item)) return undefined
    const memberPath = path(item)
    const named = (feature: FeatureGroupView | undefined) =>
      feature?.members.find(entry => sameDocumentPath(entry.path, memberPath))
    let member = named(anchored(item))
    for (const feature of featuresByPath().get(normalizeDocumentPath(memberPath)) ?? [])
      member ??= named(feature)
    if (!member) return undefined
    const resolved = icon(memberPath, member.kind)
    return resolved.fileTypeId ? resolved : undefined
  }
  function openedView(memberPath: string, active = tab(), command = false): IdeTab | undefined {
    if (!active) return undefined
    const record = command ? state?.().groupForTab(active.id) : readGroupForTab(active.id)
    const local = new Set(record?.tabIds ?? [active.id])
    return [...(command && options.currentTabs ? options.currentTabs() : workspaceTabs())]
      .sort((a, b) => Number(local.has(b.id)) - Number(local.has(a.id)))
      .find(item => available(item) && represents(item, memberPath))
  }
  function openedHere(memberPath: string): IdeTab[] {
    const active = tab()
    const record = active && state?.().groupForTab(active.id)
    const ids = new Set(record?.tabIds ?? (active ? [active.id] : []))
    return options.tabs().filter(item => ids.has(item.id) && represents(item, memberPath))
  }
  function editors(memberPath: string, local = openedHere(memberPath)): FeatureTabEditorChoice[] {
    return (project?.editors?.(memberPath) ?? []).map(editor => ({
      ...editor,
      added: local.some(item => viewMatchesEditor(item, editor))
    }))
  }
  const groups = createMemo<FeatureTabMenuGroup[]>(() =>
    candidates().map(feature => {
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
  )
  const sections = createMemo<FeatureTabMenuSection[]>(() => {
    const active = tab()
    if (!active || !canBrowse(active)) return []
    const feature = selected()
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
    const local = new Set(opened.map(item => item.id))
    const allViews = viewsByPath(
      workspaceTabs()
        .filter(available)
        .sort((a, b) => Number(local.has(b.id)) - Number(local.has(a.id)))
    )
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
                (!memberPath && item.presentation
                  ? { icon: item.presentation.icon }
                  : icon(memberPath))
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
    const result = new Map<string, FeatureTabMenuSection>()
    for (const member of feature.members) {
      // Distinct open views of one source remain explicit canonical choices under Open Tabs.
      const views = openedAt(member.path)
      if (views.length > 1) continue
      const view = feature.memberViews.get(member.path)!
      const fileIcon = icon(member.path, member.kind)
      const repeated = (feature.memberGroupCounts.get(view.group) ?? 0) > 1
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
  })
  // Connected files are pending while the project loads or indexes, including before its owner exists.
  const loading = createMemo(
    () =>
      !!tab() &&
      ((switchingTabId() === tab()!.id && !batchAdding()) ||
        (browsingFeatures() &&
          available(tab()!) &&
          (!!project?.loading[0]() ||
            (!project?.owner() && !project?.error()) ||
            (!!project?.owner() && !project.ready() && !project.error()))))
  )
  const error = createMemo(() =>
    tab()
      ? switchError() || (browsingFeatures() && available(tab()!) ? project?.error() : null) || null
      : null
  )
  const status = createMemo(() =>
    !project || !tab() || !available(tab()!)
      ? null
      : project.importsState() === 'ready'
        ? null
        : project.importsState() === 'stale'
          ? 'Rebuild to refresh imported files.'
          : 'Build to include imported files.'
  )

  function close() {
    openRequest++
    switchRequest++
    updatePopup(next => {
      next.switchingTabId = null
      next.batchAdding = false
    })
    pendingAdditions = Promise.resolve()
    updatePopup(next => {
      next.tabId = null
      next.featureKey = null
      next.error = null
    })
  }
  async function open(item: IdeTab, browseFeatures = true) {
    const canonical = currentTabs().find(tab => tab.id === item.id)
    if (!canonical) return
    item = canonical
    openedTab = canonical
    const request = ++openRequest
    switchRequest++
    updatePopup(next => {
      next.switchingTabId = null
      next.batchAdding = false
    })
    pendingAdditions = Promise.resolve()
    const generation = scopeGeneration
    updatePopup(next => {
      next.browsingFeatures = browseFeatures
      next.featureKey = null
      next.tabId = item.id
      next.error = null
    })
    // Explicit feature membership is the saved browsing context. A shared loose
    // file still asks which feature to use, while a grouped member opens its
    // connected files immediately even when that asset belongs to many features.
    const record = state?.().groupForTab(item.id)
    updatePopup(next => {
      next.choosingGroup = !record?.featureKey
    })
    if (!browseFeatures || !available(item)) return
    const owner = project?.owner()
    await project?.refresh()
    if (
      request !== openRequest ||
      generation !== scopeGeneration ||
      !sameTab(commandTab(), item) ||
      project?.owner() !== owner
    )
      return
    const existingGroup = state?.().groupForTab(item.id)
    if (commandCandidates().length === 1 && !anchored(item) && existingGroup?.featureKey !== null) {
      const feature = commandCandidates()[0]!
      state?.().selectGroup(item.id, feature.key, feature.label)
    }
  }
  function setOpen(item: IdeTab, value: boolean, browseFeatures = true) {
    if (value) void open(item, browseFeatures)
    else if (popup.tabId === item.id) close()
  }
  function selectGroup(id: string) {
    const feature = commandCandidates().find(item => item.key === id)
    if (!feature || !commandTab()) return
    if (state?.().groupForTab(commandTab()!.id)?.featureKey === null)
      updatePopup(next => {
        next.featureKey = feature.key
      })
    else state?.().selectGroup(commandTab()!.id, feature.key, feature.label)
    updatePopup(next => {
      next.choosingGroup = false
    })
  }
  async function selectPath(
    memberPath: string,
    targetTabId: string | undefined,
    connected: boolean,
    keepOpen = false,
    editorType?: string
  ) {
    const active = commandTab()
    if (!active || !canBrowse(active) || !state || popup.switchingTabId) return
    const choice = editorType
      ? editors(memberPath).find(editor => editor.id === editorType)
      : undefined
    if (editorType && !choice) return
    if (project?.isMissing(memberPath)) return
    const slots = state()
    const record = slots.groupForTab(active.id)
    const localIds = record?.tabIds ?? [active.id]
    const ordered = [...new Set([...(record?.recentTabIds ?? []), ...localIds])]
    const local = ordered.flatMap(id => currentTabs().find(item => item.id === id) ?? [])
    const existing = targetTabId
      ? local.find(item => matchesView(item, targetTabId, memberPath))
      : local.find(
          item =>
            available(item) &&
            represents(item, memberPath) &&
            (!choice || viewMatchesEditor(item, choice))
        )
    // Retained views already belong to this group. Activating one does not
    // depend on choosing a feature or loading its connected-file catalog.
    if (existing) {
      if (!keepOpen) project?.beginNavigation?.()
      if (!keepOpen && slots.activateMember(active.id, existing.id)) close()
      return
    }
    const selectedFeature = commandSelected()
    const memberIsAvailable =
      selectedFeature?.paths.some(path => sameDocumentPath(path, memberPath)) ||
      local.some(item => matchesView(item, targetTabId ?? item.id, memberPath))
    if (
      !project ||
      (connected && ((popup.choosingGroup && commandCandidates().length > 1) || !memberIsAvailable))
    )
      return
    const navigationCurrent = keepOpen ? () => true : (project.beginNavigation?.() ?? (() => true))
    const owner = project.owner()
    const groupId = options.groupId()
    const generation = scopeGeneration
    const request = ++switchRequest
    const opening = openRequest
    const relatedPaths =
      connected || commandSelected()?.paths.some(path => sameDocumentPath(path, memberPath))
        ? commandSelected()?.paths
        : undefined
    const current = () =>
      navigationCurrent() &&
      opening === openRequest &&
      generation === scopeGeneration &&
      project.owner() === owner &&
      options.groupId() === groupId &&
      state() === slots &&
      currentTabs().some(item => sameTab(item, active))
    const preferred = targetTabId
      ? workspaceTabs().find(item => available(item) && matchesView(item, targetTabId, memberPath))
      : choice
        ? workspaceTabs().find(
            item =>
              available(item) && represents(item, memberPath) && viewMatchesEditor(item, choice)
          )
        : openedView(memberPath, active, true)
    updatePopup(next => {
      next.switchingTabId = active.id
      next.batchAdding = keepOpen
      next.error = null
    })
    try {
      const changed = await slots.switchMember(
        active.id,
        isCurrent =>
          project.openFile(memberPath, groupId, isCurrent, relatedPaths, {
            // Admission stays background until switchMember records membership. An
            // intermediate activation can dismiss this picker and retire the request.
            anchorTabId: active.id,
            ...(editorType ? { editorType } : {}),
            ...(preferred ? { preferredTabId: preferred.id } : {}),
            activate: false
          }),
        current,
        memberPath,
        keepOpen ? { activate: false } : undefined
      )
      if (changed && current() && popup.tabId === active.id && !keepOpen) close()
    } catch (cause) {
      if (current() && popup.tabId === active.id)
        updatePopup(next => {
          next.error = cause instanceof Error ? cause.message : String(cause)
        })
    } finally {
      if (request === switchRequest) {
        updatePopup(next => {
          next.switchingTabId = null
          next.batchAdding = false
        })
      }
    }
  }
  function addFile(memberPath: string, editorType?: string): Promise<void> {
    const opening = openRequest
    const generation = scopeGeneration
    const adding = pendingAdditions.then(async () => {
      if (opening === openRequest && generation === scopeGeneration)
        await selectPath(memberPath, undefined, false, true, editorType)
    })
    pendingAdditions = adding
    return adding
  }
  function focusFile(memberPath: string, targetTabId?: string): void {
    const active = commandTab()
    if (!active || !state || popup.switchingTabId) return
    const target = targetTabId
      ? workspaceTabs().find(item => matchesView(item, targetTabId, memberPath))
      : openedView(memberPath)
    if (target) {
      project?.beginNavigation?.()
      if (state().activateMember(active.id, target.id)) close()
    }
  }
  const navigationOwner = createMemo(
    () => ({ owner: project?.owner(), groupId: options.groupId() }),
    {
      equals: (previous, next) => previous.owner === next.owner && previous.groupId === next.groupId
    }
  )
  // A project or group switch retires the open menu. The first owner arriving after a
  // cold start is the same project finishing its load, so an open loading pill stays.
  let previousOwner = untrack(navigationOwner)
  createEffect(
    navigationOwner,
    next => {
      const arrived = !previousOwner.owner && next.groupId === previousOwner.groupId
      previousOwner = next
      if (arrived) return
      scopeGeneration++
      switchRequest++
      updatePopup(next => {
        next.switchingTabId = null
      })
      close()
    },
    { defer: true }
  )
  const indexVersion = createMemo(
    () => ({ revision: project?.revision(), ready: project?.ready() }),
    {
      equals: (previous, next) =>
        previous.revision === next.revision && previous.ready === next.ready
    }
  )
  createEffect(
    indexVersion,
    () => {
      const active = untrack(commandTab)
      if (popup.browsingFeatures && active && available(active)) void project?.refresh()
    },
    { defer: true }
  )
  createEffect(
    () => options.tabs(),
    () => {
      // UI metadata is copied on publication; canonical tab identity alone owns
      // an admitted navigation and rejects same-ID replacements synchronously.
      if (popup.tabId && untrack(commandTab) !== openedTab) close()
    },
    { defer: true }
  )
  onCleanup(() => {
    scopeGeneration++
    openRequest++
    switchRequest++
  })

  return {
    state,
    openTabId,
    tab,
    groups,
    sections,
    selectedGroupId,
    loading,
    error,
    status,
    path,
    represents,
    editors,
    appearance,
    available,
    setOpen,
    open,
    selectGroup,
    focusFile,
    selectFile: (path: string, tabId?: string) => selectPath(path, tabId, popup.browsingFeatures),
    addFile,
    retry: () => {
      updatePopup(next => {
        next.error = null
      })
      return popup.browsingFeatures ? project?.refresh(true) : Promise.resolve()
    },
    changeGroup: () => {
      updatePopup(next => {
        next.choosingGroup = true
      })
    },
    members: (item: IdeTab) => readGroupForTab(item.id)?.tabIds ?? [item.id]
  }
}

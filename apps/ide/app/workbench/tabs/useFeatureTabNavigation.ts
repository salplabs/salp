import {
  createEffect,
  createMemo,
  getContext,
  getOwner,
  onCleanup,
  untrack
} from '@solidjs/signals'

import { Cell } from '~/shared/cell'
import type { FeatureGroupView } from './featureGroups'
import { createFeatureTabChoices, type FeatureTabList } from './featureTabChoices'
import { viewRepresentsPath, viewMatchesEditor } from '~/workbench/editor/featureViewMembership'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { FeatureTabProjectKey } from './featureTabProject'
import { indexGroups, TabGroupsKey } from './tabGroups'
import type { EditorTab } from './editorTabs'
/** Picker navigation owns views locally; focusing an existing foreign view is explicit. */
export function useFeatureTabNavigation(
  options: FeatureTabList & {
    tabsNow?(): readonly EditorTab[]
    groupId(): string
  }
) {
  const project = getOwner() ? (getContext(FeatureTabProjectKey) ?? null) : null
  const state = getOwner() ? getContext(TabGroupsKey) : null
  const popup = new Cell({
    tabId: null as string | null,
    choosingGroup: true,
    browsingFeatures: true,
    featureKey: null as string | null,
    switchingTabId: null as string | null,
    batchAdding: false,
    error: null as string | null
  })
  const updatePopup = (changes: Partial<typeof popup.now>) =>
    popup.set({ ...popup.now, ...changes })
  const groupRecords = createMemo(() => state?.().read().groups ?? [])
  const groupsByTab = createMemo(() => indexGroups(groupRecords()))
  const readGroupForTab = (id: string) => groupsByTab().get(id)
  const readGroupKey = (id: string) =>
    readGroupForTab(id)?.featureKey ??
    state?.()
      .read()
      .contexts?.find(context => context.id === id)?.key ??
    null
  const openTabId = createMemo(() => popup.value.tabId)
  const choosingGroup = createMemo(() => popup.value.choosingGroup)
  const browsingFeatures = createMemo(() => popup.value.browsingFeatures)
  const openingFeatureKey = createMemo(() => popup.value.featureKey)
  const switchingTabId = createMemo(() => popup.value.switchingTabId)
  const batchAdding = createMemo(() => popup.value.batchAdding)
  const switchError = createMemo(() => popup.value.error)
  let menu: { tab: EditorTab; additions: Promise<void> } | null = null
  const tab = createMemo(() => options.tabs().find(item => item.id === openTabId()) ?? null)
  const tabsNow = options.tabsNow ?? options.tabs
  const commandTab = () => tabsNow().find(item => item.id === popup.now.tabId) ?? null
  const choices = createFeatureTabChoices(project, options, readGroupForTab, anchored)
  const { available, path, workspaceTabs, appearance, pathsOf } = choices
  const represents = (item: EditorTab, memberPath: string) =>
    viewRepresentsPath(options.descriptions, item, memberPath, project?.representedPaths)
  const matchesView = (item: EditorTab, id: string, memberPath: string) =>
    item.id === id && (path(item) === memberPath || represents(item, memberPath))
  const canBrowse = (item: EditorTab) => available(item) || !!state?.().groupForTab(item.id)
  const features = createMemo(() => project?.groups() ?? [])
  const featuresByKey = createMemo(() => new Map(features().map(feature => [feature.key, feature])))
  const featuresOf = (item: EditorTab): readonly FeatureGroupView[] => {
    const found = new Set<FeatureGroupView>()
    for (const path of pathsOf(item))
      for (const feature of project?.featuresAt(path) ?? []) found.add(feature)
    return found.size > 1 ? features().filter(feature => found.has(feature)) : [...found]
  }
  const candidatesFor = (active: EditorTab | null, browse: boolean) =>
    browse && active && available(active) ? featuresOf(active) : []
  const candidates = createMemo(() => candidatesFor(tab(), browsingFeatures()))
  const commandCandidates = () => candidatesFor(commandTab(), popup.now.browsingFeatures)
  function anchored(item: EditorTab): FeatureGroupView | undefined {
    const key = available(item) ? state?.().groupKey(item.id) : null
    return featuresByKey().get(key ?? '')
  }
  function selectedFeatureFor(
    opening: string | null,
    anchor: string | null | undefined,
    matches: readonly FeatureGroupView[]
  ) {
    return (
      featuresByKey().get(opening ?? '') ??
      featuresByKey().get(anchor ?? '') ??
      (matches.length === 1 ? matches[0] : undefined)
    )
  }
  const selected = createMemo(() => {
    const active = browsingFeatures() && tab()
    return active
      ? selectedFeatureFor(openingFeatureKey(), readGroupKey(active.id), candidates())
      : undefined
  })
  const selectedGroupId = createMemo(() =>
    choosingGroup() && candidates().length > 1 ? null : (selected()?.key ?? null)
  )
  function openedView(memberPath: string, active = tab(), command = false): EditorTab | undefined {
    if (!active) return undefined
    const record = command ? state?.().groupForTab(active.id) : readGroupForTab(active.id)
    const local = new Set(record?.tabIds ?? [active.id])
    const views = command && options.tabsNow ? options.tabsNow() : workspaceTabs()
    let other: EditorTab | undefined
    for (const item of views) {
      if (!available(item) || !represents(item, memberPath)) continue
      if (local.has(item.id)) return item
      other ??= item
    }
    return other
  }
  function openedHere(memberPath: string): EditorTab[] {
    const active = tab()
    const record = active && readGroupForTab(active.id)
    const ids = new Set(record?.tabIds ?? (active ? [active.id] : []))
    return options.tabs().filter(item => ids.has(item.id) && represents(item, memberPath))
  }
  const editors = (memberPath: string) => choices.editors(memberPath, openedHere(memberPath))
  const groups = createMemo(() => choices.groups(candidates()))
  const sections = createMemo(() => {
    const active = tab()
    return active && canBrowse(active) ? choices.sections(active, selected()) : []
  })
  // Connected files are pending while the project loads or indexes, including before its owner exists.
  const loading = createMemo(
    () =>
      !!tab() &&
      ((switchingTabId() === tab()!.id && !batchAdding()) ||
        (browsingFeatures() &&
          available(tab()!) &&
          (!!project?.loading() ||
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
    menu = null
    updatePopup({
      tabId: null,
      featureKey: null,
      error: null,
      switchingTabId: null,
      batchAdding: false
    })
  }
  async function open(item: EditorTab, browseFeatures = true) {
    const canonical = tabsNow().find(tab => tab.id === item.id)
    if (!canonical) return
    item = canonical
    const opening = { tab: item, additions: Promise.resolve() }
    menu = opening
    updatePopup({
      tabId: item.id,
      browsingFeatures: browseFeatures,
      choosingGroup: !state?.().groupForTab(item.id)?.featureKey,
      switchingTabId: null,
      batchAdding: false,
      featureKey: null,
      error: null
    })
    if (!browseFeatures || !available(item)) return
    const owner = project?.owner()
    await project?.refresh()
    if (menu !== opening || commandTab() !== item || project?.owner() !== owner) return
    const existingGroup = state?.().groupForTab(item.id)
    const matches = commandCandidates()
    if (matches.length === 1 && !anchored(item) && existingGroup?.featureKey !== null) {
      const feature = matches[0]!
      state?.().selectGroup(item.id, feature.key, feature.label)
    }
  }
  function setOpen(item: EditorTab, value: boolean, browseFeatures = true) {
    if (value) void open(item, browseFeatures)
    else if (popup.now.tabId === item.id) close()
  }
  function selectGroup(id: string) {
    const feature = commandCandidates().find(item => item.key === id)
    if (!feature || !commandTab()) return
    if (state?.().groupForTab(commandTab()!.id)?.featureKey === null)
      updatePopup({ featureKey: feature.key })
    else state?.().selectGroup(commandTab()!.id, feature.key, feature.label)
    updatePopup({ choosingGroup: false })
  }
  async function selectPath(
    memberPath: string,
    targetTabId: string | undefined,
    connected: boolean,
    keepOpen = false,
    editorType?: string
  ) {
    const active = commandTab()
    if (!active || !canBrowse(active) || !state || popup.now.switchingTabId) return
    const choice = editorType
      ? editors(memberPath).find(editor => editor.id === editorType)
      : undefined
    if (editorType && !choice) return
    if (project?.isMissing(memberPath)) return
    const slots = state()
    const record = slots.groupForTab(active.id)
    const localIds = record?.tabIds ?? [active.id]
    const ordered = [...new Set([...(record?.recentTabIds ?? []), ...localIds])]
    const tabs = tabsNow()
    const local = ordered.flatMap(id => tabs.find(item => item.id === id) ?? [])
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
    const matches = commandCandidates()
    const selectedFeature = popup.now.browsingFeatures
      ? selectedFeatureFor(
          popup.now.featureKey,
          available(active) ? slots.groupKey(active.id) : null,
          matches
        )
      : undefined
    const connectedMember = selectedFeature?.paths.some(path => sameDocumentPath(path, memberPath))
    const memberIsAvailable =
      connectedMember || local.some(item => matchesView(item, targetTabId ?? item.id, memberPath))
    if (
      !project ||
      (connected && ((popup.now.choosingGroup && matches.length > 1) || !memberIsAvailable))
    )
      return
    const navigationCurrent = keepOpen ? () => true : (project.beginNavigation?.() ?? (() => true))
    const owner = project.owner()
    const groupId = options.groupId()
    const opening = menu
    const relatedPaths = connected || connectedMember ? selectedFeature?.paths : undefined
    const current = () =>
      navigationCurrent() &&
      menu === opening &&
      project.owner() === owner &&
      options.groupId() === groupId &&
      state() === slots &&
      tabsNow().includes(active)
    const preferred = targetTabId
      ? workspaceTabs().find(item => available(item) && matchesView(item, targetTabId, memberPath))
      : choice
        ? workspaceTabs().find(
            item =>
              available(item) && represents(item, memberPath) && viewMatchesEditor(item, choice)
          )
        : openedView(memberPath, active, true)
    updatePopup({ switchingTabId: active.id, batchAdding: keepOpen, error: null })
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
      if (changed && current() && popup.now.tabId === active.id && !keepOpen) close()
    } catch (cause) {
      if (current() && popup.now.tabId === active.id)
        updatePopup({ error: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      if (menu === opening) {
        updatePopup({ switchingTabId: null, batchAdding: false })
      }
    }
  }
  function addFile(memberPath: string, editorType?: string): Promise<void> {
    const opening = menu
    if (!opening) return Promise.resolve()
    opening.additions = opening.additions.then(async () => {
      if (menu === opening) await selectPath(memberPath, undefined, false, true, editorType)
    })
    return opening.additions
  }
  function focusFile(memberPath: string, targetTabId?: string): void {
    const active = commandTab()
    if (!active || !state || popup.now.switchingTabId) return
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
      if (popup.now.browsingFeatures && active && available(active)) void project?.refresh()
    },
    { defer: true }
  )
  createEffect(
    () => options.tabs(),
    () => {
      // UI metadata is copied on publication; canonical tab identity alone owns
      // an admitted navigation and rejects same-ID replacements synchronously.
      if (popup.now.tabId && untrack(commandTab) !== menu?.tab) close()
    },
    { defer: true }
  )
  onCleanup(() => {
    menu = null
  })

  return {
    state,
    groupsByTab,
    openTabId,
    tab,
    groups,
    sections,
    selectedGroupId,
    loading,
    error,
    status,
    path,
    viewsByPath: choices.viewsByPath,
    editors,
    appearance,
    available,
    setOpen,
    open,
    selectGroup,
    focusFile,
    selectFile: (path: string, tabId?: string) =>
      selectPath(path, tabId, popup.now.browsingFeatures),
    addFile,
    retry: () => {
      updatePopup({ error: null })
      return popup.now.browsingFeatures ? project?.refresh(true) : Promise.resolve()
    },
    changeGroup: () => {
      updatePopup({ choosingGroup: true })
    },
    members: (item: EditorTab) => readGroupForTab(item.id)?.tabIds ?? [item.id]
  }
}

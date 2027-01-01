import type { PathMove } from '~/workbench/editor/studioFiles'
import {
  createTabId,
  type IdeFileTab,
  type IdeSourceDocumentTab,
  type IdeTab,
  isSourceDocumentTab
} from './ideTabs'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import type { TabDescriptions } from './tabs'
import { Cell } from '~/shared/cell'
import { TabGroups, type SerializedTabGroup } from './tabGroups'
import { keepUnchanged, sameContents } from '~/shared/publication'

export const MAX_EDITOR_GROUPS = 3

export type EditorTabOpenOptions = {
  readonly?: boolean
  /** Background opens retain the selected tab, document and pane. Defaults to true. */
  activate?: boolean
}

export type EditorDocumentInput = EditorTabOpenOptions & {
  path: string
  /** Absent while the file cannot be read. The document then reads it itself, and can try again. */
  content?: string
  /** The text on disk if `content` is an unsaved draft. Null if the file doesn't exist yet. */
  baseline?: string | null
  dirty?: boolean
  preview?: boolean
  /** Explicit placement opts out of activating an existing grouped view. */
  reuseAcrossGroups?: boolean
}

export interface EditorGroup {
  id: string
  tabIds: string[]
  activeTabId: string | null
}

function createEmptyGroup(): EditorGroup {
  return {
    id: createTabId(),
    tabIds: [],
    activeTabId: null
  }
}

/** Stored groups with those of their tabs that are still there. Each shows one, if it has any. */
export function groupsWith(groups: readonly EditorGroup[], tabs: readonly IdeTab[]): EditorGroup[] {
  const existing = new Set(tabs.map(tab => tab.id))
  return groups.slice(0, MAX_EDITOR_GROUPS).map(group => {
    const tabIds = group.tabIds.filter(id => existing.has(id))
    const isActiveThere = tabIds.includes(group.activeTabId ?? '')
    return {
      ...group,
      tabIds,
      activeTabId: isActiveThere ? group.activeTabId : (tabIds[0] ?? null)
    }
  })
}

export class EditorGroupStore {
  constructor(
    readonly descriptions: TabDescriptions,
    private readonly options: {
      admit?: (tab: IdeTab) => void
      release?: (id: string) => void
      sourcePaths?: (tab: IdeTab) => readonly string[]
      isDirtyNow?: (tabId: string) => boolean
    } = {}
  ) {}
  readonly tabGroups: TabGroups = new TabGroups(this)

  isDirtyNow(id: string) {
    return this.options.isDirtyNow?.(id) ?? false
  }

  private readonly tabs = new Map<string, IdeTab>()
  readonly panes: EditorGroup[] = [createEmptyGroup()]
  private focusedGroupId = this.panes[0]!.id

  private readonly tabPresentations = new Map<
    string,
    { initial: Set<string>; activeTabId: string | null; current(): boolean }
  >()

  /** Keep background admissions out of the pane until the complete group is ready.
   * Canonical queries remain live; other panes and existing tabs keep updating. */
  deferNewTabPresentation(paneId: string, current: () => boolean): () => void {
    const pane = this.getGroup(paneId)
    if (!pane) return () => {}
    const presentation = { initial: new Set(pane.tabIds), activeTabId: pane.activeTabId, current }
    this.tabPresentations.set(paneId, presentation)
    return () => {
      if (this.tabPresentations.get(paneId) !== presentation) return
      this.tabPresentations.delete(paneId)
      this.publish()
    }
  }

  private readonly published = new Cell(this.snapshot())
  readonly read = () => this.published.value

  hiddenPresentationTabs(): Set<string> {
    const hidden = new Set<string>()
    for (const group of this.panes) {
      const presentation = this.tabPresentations.get(group.id)
      if (presentation?.current())
        for (const id of group.tabIds) if (!presentation.initial.has(id)) hidden.add(id)
    }
    return hidden
  }

  presentTabGroups(
    groups: SerializedTabGroup[],
    hidden: ReadonlySet<string>
  ): SerializedTabGroup[] {
    if (!hidden.size) return groups
    return groups
      .map(group => ({
        ...group,
        tabIds: group.tabIds.filter(id => !hidden.has(id)),
        recentTabIds: group.recentTabIds.filter(id => !hidden.has(id))
      }))
      .filter(group => group.tabIds.length)
  }

  snapshot() {
    const hidden = this.hiddenPresentationTabs()
    const groups = this.listGroups()
    for (const group of groups) {
      const presentation = this.tabPresentations.get(group.id)
      if (!presentation?.current()) continue
      group.tabIds = group.tabIds.filter(id => !hidden.has(id))
      if (group.activeTabId && hidden.has(group.activeTabId)) {
        group.activeTabId = group.tabIds.includes(presentation.activeTabId ?? '')
          ? presentation.activeTabId
          : (group.tabIds[0] ?? null)
      }
    }
    return {
      groups,
      tabs: this.listTabs()
        .filter(tab => !hidden.has(tab.id))
        .map(tab => ({ ...tab })),
      contexts: this.tabGroups.selectedFeatures(),
      focusedGroupId: this.focusedGroupId,
      tabGroups: this.presentTabGroups(this.tabGroups.snapshot(), hidden)
    }
  }
  publish(restored = false): void {
    const before = this.published.now
    const next = this.snapshot()
    next.groups = keepUnchanged(before.groups, next.groups, 'tabIds')
    // A restored tab can have the same ID and fields but owns a new session.
    if (!restored) next.tabs = keepUnchanged(before.tabs, next.tabs)
    next.contexts = keepUnchanged(before.contexts, next.contexts)
    next.tabGroups = keepUnchanged(before.tabGroups, next.tabGroups, 'tabIds', 'recentTabIds')
    if (sameContents(before, next)) return
    this.published.set(next)
  }

  listGroups(): EditorGroup[] {
    return this.panes.map(group => ({
      ...group,
      tabIds: [...group.tabIds]
    }))
  }

  listTabs(): IdeTab[] {
    return [...this.tabs.values()]
  }

  /** Restore metadata after the workspace has loaded its document resources. */
  restoreLayout(
    groups: EditorGroup[],
    tabs: IdeTab[],
    focusedGroupId: string,
    tabGroups: readonly SerializedTabGroup[]
  ): void {
    try {
      const previous = [...this.tabs.keys()]
      this.tabs.clear()
      for (const tab of tabs) {
        this.tabs.set(tab.id, tab)
        this.options.admit?.(tab)
      }
      // Recovery reopens tabs created while the layout loaded in the same turn.
      queueMicrotask(() => {
        for (const id of previous) if (!this.tabs.has(id)) this.options.release?.(id)
      })
      const restored = groupsWith(groups, tabs)
      this.panes.splice(
        0,
        this.panes.length,
        ...(restored.length ? restored : [createEmptyGroup()])
      )
      this.focusedGroupId = this.panes.some(group => group.id === focusedGroupId)
        ? focusedGroupId
        : this.panes[0]!.id
      this.tabGroups.normalize(tabGroups)
    } finally {
      this.publish(true)
    }
  }

  getTab(id: string): IdeTab | undefined {
    return this.tabs.get(id)
  }

  getFocusedGroupId(): string {
    return this.focusedGroupId
  }

  getFocusedGroup(): EditorGroup {
    return this.requireGroup(this.focusedGroupId)
  }

  getGroup(id: string): EditorGroup | undefined {
    return this.panes.find(group => group.id === id)
  }

  paneForTab(tabId: string): EditorGroup | undefined {
    return this.panes.find(group => group.tabIds.includes(tabId))
  }

  getActiveTab(groupId?: string): IdeTab | undefined {
    const group = this.getGroup(groupId ?? this.focusedGroupId)
    return group?.activeTabId ? this.tabs.get(group.activeTabId) : undefined
  }

  focusGroup(groupId: string): void {
    this.requireGroup(groupId)
    if (this.focusedGroupId === groupId) return
    this.focusedGroupId = groupId
    this.publish()
  }

  setActive(groupId: string, tabId: string): void {
    const group = this.requireGroup(groupId)
    if (!group.tabIds.includes(tabId)) throw new Error(`Tab ${tabId} is not in group ${groupId}`)
    group.activeTabId = tabId
    this.focusedGroupId = groupId
    this.tabGroups.recordActivation(tabId)
    this.publish()
  }

  pinTab(tabId: string): boolean {
    return this.setPreview(tabId, false)
  }

  unpinTab(tabId: string): boolean {
    return !this.tabGroups.isDirtyNow(tabId) && this.setPreview(tabId, true)
  }

  private setPreview(tabId: string, preview: boolean) {
    let changed = false
    for (const id of this.tabGroups.memberTabIds(tabId)) {
      const tab = this.tabs.get(id)!
      if (tab.preview === preview) continue
      tab.preview = preview
      changed = true
    }
    if (changed) this.publish()
    return changed
  }

  /** Keeps every tab that edits the document of a file, and says whether one was temporary. */
  pinFile(path: string): boolean {
    let changed = false
    for (const tab of this.sourceTabs(path)) {
      changed ||= tab.preview
      tab.preview = false
    }
    if (changed) this.publish()
    return changed
  }

  /** The tabs that edit the document of a file. */
  sourceTabs(path: string): IdeSourceDocumentTab[] {
    return this.listTabs()
      .filter(isSourceDocumentTab)
      .filter(tab => sameDocumentPath(tab.path, path))
  }

  referencesPath(path: string): boolean {
    return this.findSourceOwner(path) !== null
  }

  focusedFirst() {
    const focused = this.getFocusedGroup()
    return [focused, ...this.panes.filter(group => group !== focused)]
  }

  findTabByPath(path: string): { group: EditorGroup; tab: IdeFileTab } | null {
    for (const group of this.focusedFirst()) {
      for (const id of group.tabIds) {
        const tab = this.tabs.get(id)
        if (tab?.kind === 'file' && sameDocumentPath(tab.path, path)) return { group, tab }
      }
    }
    return null
  }

  /** A contributed editor that owns this canonical source, preferring the focused group. */
  findSourceOwner(path: string): { group: EditorGroup; tab: IdeTab } | null {
    for (const group of this.focusedFirst()) {
      for (const tabId of group.tabIds) {
        const tab = this.tabs.get(tabId)
        if (
          tab &&
          (this.options.sourcePaths?.(tab) ?? this.descriptions.tabSourcePaths(tab)).some(source =>
            sameDocumentPath(source, path)
          )
        )
          return { group, tab }
      }
    }
    return null
  }

  /** Reuse a matching view or place the new tab in the focused pane. */
  openTab<T extends IdeTab>(
    candidate: T,
    reuse?: (tab: T) => boolean | void,
    options?: {
      activate?: boolean
      preserveViewIdentity?: boolean
      /** Source editors share the document across panes and never evict a preview. */
      source?: 'focused' | 'workspace'
    }
  ): { tab: T; replaced: IdeTab[]; groupId: string } {
    const definition = this.descriptions.definitionOf(candidate)
    const focused = this.getFocusedGroup()
    const activate = options?.activate !== false
    const workspace = definition.reuse === 'workspace'
    const panes = workspace
      ? this.panes
      : options?.source === 'workspace'
        ? this.focusedFirst()
        : [focused]
    const matchView =
      definition.reuse || (!options?.source && (options?.preserveViewIdentity || !activate))
    try {
      for (const group of panes) {
        for (const id of group.tabIds) {
          const tab = this.tabs.get(id)
          if (tab?.kind !== candidate.kind) continue
          if (!workspace && !sameDocumentPath(tab.path, candidate.path)) continue
          if (
            matchView &&
            this.descriptions.tabIdentity(tab) !== this.descriptions.tabIdentity(candidate)
          )
            continue
          const existing = tab as T
          if (reuse?.(existing) === false) continue
          definition.refresh?.(existing, candidate)
          this.options.admit?.(existing)
          if (options?.source || (!candidate.preview && !workspace)) existing.preview = false
          if (activate) {
            group.activeTabId = id
            this.focusedGroupId = group.id
            if (!workspace || candidate.preview) this.tabGroups.recordActivation(id)
          }
          return { tab: existing, replaced: [], groupId: group.id }
        }
      }
      const replaced =
        candidate.preview && !options?.source ? this.replacePreviewTabs(focused, !activate) : []
      if (!candidate.title && definition.defaultTitle) candidate.title = definition.defaultTitle
      this.tabs.set(candidate.id, candidate)
      this.options.admit?.(candidate)
      for (const tab of replaced) this.options.release?.(tab.id)
      focused.tabIds.push(candidate.id)
      if (activate) focused.activeTabId = candidate.id
      return { tab: candidate, replaced, groupId: focused.id }
    } finally {
      this.publish()
    }
  }

  /** Keep an open agent tab title in step with its thread. */
  retitleAgent(threadId: string, title: string): void {
    try {
      for (const tab of this.tabs.values()) {
        if (tab.kind === 'agent' && tab.threadId === threadId) tab.title = title
      }
    } finally {
      this.publish()
    }
  }

  closeTab(tabId: string): IdeTab | null {
    try {
      this.tabGroups.invalidate(tabId)
      const tab = this.tabs.get(tabId)
      if (!tab) return null
      const group = this.paneForTab(tabId)
      if (group) this.removeTabFromGroup(group, tabId)
      this.tabs.delete(tabId)
      this.options.release?.(tabId)
      this.tabGroups.removeTab(tabId)
      if (group?.tabIds.length === 0 && this.panes.length > 1) this.removeGroup(group.id)
      return tab
    } finally {
      this.publish()
    }
  }

  splitRight(): boolean {
    const source = this.getFocusedGroup()
    if (!this.canSplitRight() || !this.tabs.has(source.activeTabId!)) return false
    this.moveTab(source.activeTabId!, this.insertPane(source, 'after'))
    return true
  }

  canSplitRight(): boolean {
    const source = this.getFocusedGroup()
    return (
      this.canCreateGroupBeside() &&
      !!source.activeTabId &&
      this.tabGroups.visibleTabs(source.id).length >= 2
    )
  }

  private insertPane(relative: EditorGroup, side: 'before' | 'after') {
    const target = createEmptyGroup()
    this.panes.splice(this.panes.indexOf(relative) + Number(side === 'after'), 0, target)
    return target.id
  }

  splitTabBeside(tabId: string, relativeToGroupId: string, side: 'before' | 'after'): boolean {
    if (!this.canCreateGroupBeside() || !this.tabs.has(tabId)) return false
    const relative = this.requireGroup(relativeToGroupId)
    if (!this.canSplitTabBeside(tabId, relativeToGroupId)) return false
    this.moveTab(tabId, this.insertPane(relative, side))
    return true
  }

  canSplitTabBeside(tabId: string, relativeToGroupId: string): boolean {
    if (!this.canCreateGroupBeside() || !this.tabs.has(tabId) || !this.getGroup(relativeToGroupId))
      return false
    const source = this.paneForTab(tabId)
    return (
      !!source &&
      (source.id !== relativeToGroupId || this.tabGroups.visibleTabs(source.id).length !== 1)
    )
  }

  createGroupBeside(relativeToGroupId: string, side: 'before' | 'after'): string | null {
    if (!this.canCreateGroupBeside()) return null
    this.focusedGroupId = this.insertPane(this.requireGroup(relativeToGroupId), side)
    this.publish()
    return this.focusedGroupId
  }

  canCreateGroupBeside(): boolean {
    return this.panes.length < MAX_EDITOR_GROUPS
  }

  /** Remap tab paths after a file/folder rename (exact match or under `from/`). */
  remapPath(
    from: string,
    to: string,
    adoptReadonly = false,
    companions: readonly PathMove[] = []
  ): void {
    try {
      const tabs = this.listTabs()
      if (adoptReadonly)
        for (const tab of tabs) if (sameDocumentPath(tab.path, from)) tab.readonly = false
      const changed = tabs
        .filter(tab => {
          let moved = this.descriptions.moveTabPaths(tab, from, to)
          for (const [source, target] of companions)
            if (this.descriptions.moveTabPaths(tab, source, target)) moved = true
          return moved
        })
        .map(tab => tab.id)
      this.tabGroups.didRemapPaths(changed)
    } finally {
      this.publish()
    }
  }

  moveTab(
    tabId: string,
    toGroupId: string,
    index?: number,
    targetTabGroupId?: string | null
  ): void {
    try {
      if (!this.tabs.has(tabId)) throw new Error(`No tab with id ${tabId}`)
      const targetPane = this.requireGroup(toGroupId)
      const sourcePane = this.paneForTab(tabId)
      if (!sourcePane) throw new Error(`Tab ${tabId} is not in any group`)
      const sourceGroup = this.tabGroups.groupForTab(tabId)
      const visible = this.tabGroups.visibleTabs(toGroupId)
      const target = index === undefined ? undefined : visible[Math.max(0, index)]
      const targetGroup = target ? this.tabGroups.groupForTab(target.id) : null
      const insertion = target
        ? targetGroup && !targetGroup.expanded
          ? Math.min(...targetGroup.tabIds.map(id => targetPane.tabIds.indexOf(id)))
          : targetPane.tabIds.indexOf(target.id)
        : targetPane.tabIds.length
      if (targetTabGroupId) {
        const destination = this.tabGroups.get(targetTabGroupId)
        if (destination?.paneId !== toGroupId)
          throw new Error('The target tab group is not in this editor pane')
        this.tabGroups.moveInto(tabId, destination, insertion)
        return
      }
      const moving = sourceGroup && !sourceGroup.expanded ? [...sourceGroup.tabIds] : [tabId]
      this.tabGroups.invalidate(tabId)
      const previous = index === undefined ? undefined : visible[Math.max(0, index - 1)]
      const adjacentGroup =
        targetGroup ?? (previous ? this.tabGroups.groupForTab(previous.id) : null)
      if (
        sourceGroup?.expanded &&
        (targetTabGroupId === null ||
          sourcePane.id !== toGroupId ||
          adjacentGroup?.id !== sourceGroup.id)
      )
        this.tabGroups.detach(tabId)
      this.relocateTabs(moving, toGroupId, insertion, tabId)
      this.tabGroups.didMove(tabId, toGroupId)
    } finally {
      this.publish()
    }
  }

  /** Group membership decides what moves; this primitive only relocates canonical IDs. */
  relocateTabs(
    tabIds: readonly string[],
    toGroupId: string,
    index?: number,
    activeId = tabIds[0]
  ): void {
    if (!tabIds.length) return
    const target = this.requireGroup(toGroupId)
    const source = this.paneForTab(tabIds[0]!)
    if (!source || tabIds.some(id => !source.tabIds.includes(id)))
      throw new Error('Moved tabs must belong to one editor pane')
    const moving = new Set(tabIds)
    const insertion = Math.max(0, Math.min(index ?? target.tabIds.length, target.tabIds.length))
    const removedBefore =
      source === target ? source.tabIds.slice(0, insertion).filter(id => moving.has(id)).length : 0
    const remaining = source.tabIds.filter(id => !moving.has(id))
    source.tabIds.splice(0, source.tabIds.length, ...remaining)
    target.tabIds.splice(Math.max(0, insertion - removedBefore), 0, ...tabIds)
    if (source !== target && source.activeTabId && moving.has(source.activeTabId)) {
      source.activeTabId = remaining[0] ?? null
      if (source.activeTabId) this.tabGroups.recordActivation(source.activeTabId)
    }
    if (activeId && source !== target) {
      target.activeTabId = activeId
      this.focusedGroupId = toGroupId
    }
    if (!source.tabIds.length && this.panes.length > 1) this.removeGroup(source.id)
  }

  clear(): void {
    try {
      for (const id of this.tabs.keys()) this.options.release?.(id)
      this.tabs.clear()
      this.tabGroups.normalize([])
      this.panes.splice(0, this.panes.length, createEmptyGroup())
      this.focusedGroupId = this.panes[0]!.id
    } finally {
      this.publish()
    }
  }

  private requireGroup(id: string): EditorGroup {
    const group = this.getGroup(id)
    if (!group) {
      throw new Error(`No editor group with id ${id}`)
    }
    return group
  }

  private replacePreviewTabs(group: EditorGroup, preserveActive = false): IdeTab[] {
    const candidates: IdeTab[] = []
    for (const id of group.tabIds) {
      const tab = this.tabs.get(id)
      if (!tab?.preview) continue
      if (this.isDirtyNow(id)) this.pinTab(id)
      else if (!preserveActive || id !== group.activeTabId) candidates.push(tab)
    }
    // A later dirty member may have pinned a candidate in the same group.
    const replaced = candidates.filter(tab => tab.preview)
    const finish = this.tabGroups.beginClose(replaced.map(tab => tab.id))
    try {
      for (const tab of replaced) {
        this.removeTabFromGroup(group, tab.id)
        this.tabs.delete(tab.id)
        this.tabGroups.removeTab(tab.id)
      }
    } finally {
      finish()
    }
    return replaced
  }

  private removeTabFromGroup(group: EditorGroup, tabId: string): void {
    const index = group.tabIds.indexOf(tabId)
    if (index >= 0) {
      group.tabIds.splice(index, 1)
    }
    if (group.activeTabId === tabId) {
      group.activeTabId = group.tabIds[Math.min(index, group.tabIds.length - 1)] ?? null
      if (group.activeTabId) this.tabGroups.recordActivation(group.activeTabId)
    }
  }

  private removeGroup(groupId: string) {
    const index = this.panes.findIndex(group => group.id === groupId)
    if (index < 0 || this.panes.length <= 1) return
    this.panes.splice(index, 1)
    if (this.focusedGroupId === groupId) {
      const next = this.panes[Math.min(index, this.panes.length - 1)]!
      this.focusedGroupId = next.id
    }
  }
}

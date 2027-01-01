import {
  createFileTab,
  createDiffTab,
  createMediaTab,
  titleFromPath,
  type IdeFileTab,
  type IdeDiffTab,
  type IdeSourceDocumentTab,
  type IdeMediaTab,
  type IdeTab,
  isSourceDocumentTab
} from './ideTabs'
import {
  agentReviewTitle,
  createAgentReviewTab,
  createAgentTab,
  type IdeAgentReviewTab,
  type IdeAgentTab
} from '../agent/agentContracts'
import { createFeatureStudioTab, type IdeFeatureStudioTab } from '~/featureStudio/featureStudioTab'
import { documentPathSuffix, sameDocumentPath } from './documentIdentity'
import type { EditorLanguage } from '../codeEditor/editorLanguage'
import { createSignal, runWithOwner } from '@solidjs/signals'
import { TabGroups, type SerializedTabGroup } from './tabGroups'
import { keepUnchanged, sameContents } from '~/utils/publication'

export const MAX_EDITOR_GROUPS = 3

/** Metadata for an open source document; content and history live in resources. */
export type EditorDocument = {
  readonly id: string
  path: string
  language: EditorLanguage
  isSameDocument(path: string | null | undefined): boolean
}

export type EditorTabOpenOptions = {
  readonly?: boolean
  /** Background opens retain the selected tab, document and pane. Defaults to true. */
  activate?: boolean
}

export type EditorDocumentInput = EditorTabOpenOptions & {
  id?: string
  path: string
  language?: EditorLanguage
  /** Absent while the file cannot be read. The document then reads it itself, and can try again. */
  content?: string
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

export type OpenFileTabResult = {
  tab: IdeFileTab
  /** Preview tabs removed from the focused group (may still exist in other groups). */
  replaced: IdeTab[]
  groupId: string
}

export type OpenDiffTabResult = {
  tab: IdeDiffTab
  replaced: IdeTab[]
  groupId: string
}

export type OpenMediaTabResult = {
  tab: IdeMediaTab
  replaced: IdeTab[]
  groupId: string
}

export type OpenSourceEditorResult<T extends IdeSourceDocumentTab> = {
  tab: T
  replaced: IdeTab[]
  groupId: string
}

export type CloseTabResult = {
  tab: IdeTab
  /** True when no remaining tab references this document. */
  documentOrphaned: boolean
  removedGroupId: string | null
}

function createGroupId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `group-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

function createEmptyGroup(): EditorGroup {
  return {
    id: createGroupId(),
    tabIds: [],
    activeTabId: null
  }
}

/**
 * VS Code-style editor workspace: up to {@link MAX_EDITOR_GROUPS} panes,
 * each with its own tab strip. File entries are metadata only; source content
 * and lifetimes belong to the host-owned resource registry.
 */
export class EditorGroupStore {
  constructor(
    private readonly options: {
      sourcePaths?: (tab: IdeTab) => readonly string[]
      isDirty?: (tabId: string) => boolean
    } = {}
  ) {}
  readonly tabGroups = new TabGroups({
    focusedPane: () => this.focusedGroupId,
    changed: () => this.publish(),
    presentGroups: groups => this.presentTabGroups(groups),
    presentTabIds: ids => {
      const hidden = this.hiddenPresentationTabs()
      return hidden.size ? ids.filter(id => !hidden.has(id)) : ids
    },
    move: (tabIds, paneId, index) => this.relocateTabs(tabIds, paneId, index),
    groups: () => this.groups,
    getTab: id => this.tabs.get(id),
    activate: (groupId, tabId) => this.setActive(groupId, tabId),
    pin: id => this.pinTab(id),
    isDirty: id => this.options.isDirty?.(id) ?? false
  })

  private readonly tabs = new Map<string, IdeTab>()
  private readonly groups: EditorGroup[] = [createEmptyGroup()]
  private focusedGroupIdValue = this.groups[0]!.id
  private readonly documents = new Map<string, EditorDocument>()
  private activeDocumentIdValue: string | null = null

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
      this.tabGroups.refreshPresentation()
    }
  }

  /** Immutable native publication; command queries below use canonical metadata. */
  private published = this.snapshot()
  private readonly nativeState = createSignal(this.published)
  readonly read = this.nativeState[0]

  private hiddenPresentationTabs(): Set<string> {
    const hidden = new Set<string>()
    for (const group of this.groups) {
      const presentation = this.tabPresentations.get(group.id)
      if (presentation?.current())
        for (const id of group.tabIds) if (!presentation.initial.has(id)) hidden.add(id)
    }
    return hidden
  }

  private presentTabGroups(
    groups: SerializedTabGroup[],
    hidden = this.hiddenPresentationTabs()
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
    let activeDocumentId = this.activeDocumentIdValue
    if (hidden.has(this.getActiveTab()?.id ?? '')) {
      const visibleId = groups.find(group => group.id === this.focusedGroupIdValue)?.activeTabId
      const visibleTab = visibleId ? this.tabs.get(visibleId) : undefined
      activeDocumentId =
        visibleTab && isSourceDocumentTab(visibleTab) ? visibleTab.documentId : null
    }
    return {
      groups,
      tabs: this.listTabs()
        .filter(tab => !hidden.has(tab.id))
        .map(
          tab =>
            ({
              ...tab,
              ...(tab.featureSlot ? { featureSlot: { ...tab.featureSlot } } : {})
            }) as IdeTab
        ),
      documents: this.listDocuments().map(document => ({ ...document })),
      focusedGroupId: this.focusedGroupIdValue,
      activeDocumentId,
      tabGroups: this.presentTabGroups(this.tabGroups.snapshot(), hidden)
    }
  }
  private publish(): void {
    const before = this.published
    const next = this.snapshot()
    next.groups = keepUnchanged(before.groups, next.groups, 'tabIds')
    next.tabs = keepUnchanged(before.tabs, next.tabs, 'featureSlot')
    next.documents = keepUnchanged(before.documents, next.documents)
    next.tabGroups = keepUnchanged(before.tabGroups, next.tabGroups, 'tabIds', 'recentTabIds')
    if (sameContents(before, next)) return
    this.published = next
    runWithOwner(null, () => this.nativeState[1](next))
  }

  private get focusedGroupId(): string {
    return this.focusedGroupIdValue
  }

  private set focusedGroupId(value: string) {
    this.focusedGroupIdValue = value
  }

  listGroups(): EditorGroup[] {
    return this.groups.map(group => ({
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
      this.tabs.clear()
      for (const tab of tabs) this.tabs.set(tab.id, tab)
      // A restored tab can have the ID and the values of one that is gone, but is another one.
      this.published = { ...this.published, tabs: [] }
      const restored = groups.slice(0, MAX_EDITOR_GROUPS).map(group => {
        const tabIds = group.tabIds.filter(id => this.tabs.has(id))
        return {
          ...group,
          tabIds,
          activeTabId: tabIds.includes(group.activeTabId ?? '')
            ? group.activeTabId
            : (tabIds[0] ?? null)
        }
      })
      this.groups.splice(
        0,
        this.groups.length,
        ...(restored.length ? restored : [createEmptyGroup()])
      )
      this.focusedGroupId = this.groups.some(group => group.id === focusedGroupId)
        ? focusedGroupId
        : this.groups[0]!.id
      this.tabGroups.normalize(tabGroups)
      const active = this.getActiveTab()
      this.activeDocumentIdValue = active && isSourceDocumentTab(active) ? active.documentId : null
    } finally {
      this.publish()
    }
  }

  listDocuments(): EditorDocument[] {
    return [...this.documents.values()]
  }

  getDocument(id: string): EditorDocument | undefined {
    return this.documents.get(id)
  }

  getDocumentByPath(path: string): EditorDocument | undefined {
    return this.listDocuments().find(document => document.isSameDocument(path))
  }

  getActiveDocument(): EditorDocument | undefined {
    const id = this.activeDocumentIdValue
    return id ? this.documents.get(id) : undefined
  }

  registerDocument(document: EditorDocument, activate = true): void {
    try {
      this.documents.set(document.id, document)
      if (activate) this.activeDocumentIdValue = document.id
    } finally {
      this.publish()
    }
  }

  setActiveDocument(id: string): void {
    if (!this.documents.has(id)) throw new Error(`No editor document with id ${id}`)
    if (this.activeDocumentIdValue === id) return
    this.activeDocumentIdValue = id
    this.publish()
  }

  removeDocument(id: string): void {
    try {
      if (!this.documents.delete(id)) return
      if (this.activeDocumentIdValue === id) {
        this.activeDocumentIdValue = this.documents.keys().next().value ?? null
      }
    } finally {
      this.publish()
    }
  }

  clearDocuments(): void {
    try {
      this.documents.clear()
      this.activeDocumentIdValue = null
    } finally {
      this.publish()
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
    return this.groups.find(group => group.id === id)
  }

  getActiveTab(groupId?: string): IdeTab | undefined {
    // Restore/retirement publishes group membership before focus metadata. Read-only
    // projections must tolerate that interval; mutating commands still require a group.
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
    try {
      const group = this.requireGroup(groupId)
      if (!group.tabIds.includes(tabId)) {
        throw new Error(`Tab ${tabId} is not in group ${groupId}`)
      }
      group.activeTabId = tabId
      this.tabGroups.didActivate(tabId)
      const tab = this.tabs.get(tabId)
      if (isSourceDocumentTab(tab) && this.documents.has(tab.documentId))
        this.activeDocumentIdValue = tab.documentId
      this.focusedGroupId = groupId
    } finally {
      this.publish()
    }
  }

  pinTab(tabId: string): boolean {
    let changed = false
    for (const id of this.tabGroups.memberTabIds(tabId)) {
      const tab = this.tabs.get(id)!
      if (tab.preview) {
        tab.preview = false
        changed = true
      }
    }
    if (changed) this.publish()
    return changed
  }

  unpinTab(tabId: string): boolean {
    if (this.tabGroups.isDirty(tabId)) return false
    let changed = false
    for (const id of this.tabGroups.memberTabIds(tabId)) {
      const tab = this.tabs.get(id)!
      if (!tab.preview) {
        tab.preview = true
        changed = true
      }
    }
    if (changed) this.publish()
    return changed
  }

  /** Pin every tab that views the given document. Returns whether any tab changed. */
  pinDocument(documentId: string): boolean {
    let changed = false
    for (const tab of this.tabs.values()) {
      if (isSourceDocumentTab(tab) && tab.documentId === documentId && tab.preview) {
        tab.preview = false
        changed = true
      }
    }
    if (changed) this.publish()
    return changed
  }

  referencesDocument(documentId: string): boolean {
    for (const tab of this.tabs.values()) {
      if (isSourceDocumentTab(tab) && tab.documentId === documentId) {
        return true
      }
    }
    return false
  }

  referencesPath(path: string): boolean {
    for (const tab of this.tabs.values()) {
      if (
        (isSourceDocumentTab(tab) ||
          (!!tab.lifecycle && tab.lifecycle.retainsSource !== false) ||
          tab.kind === 'audio') &&
        sameDocumentPath(tab.path, path)
      ) {
        return true
      }
    }
    return this.findSourceOwner(path) !== null
  }

  /** First tab (any group) for a path, preferring the focused group. */
  findTabByPath(path: string): { group: EditorGroup; tab: IdeFileTab } | null {
    const focused = this.getFocusedGroup()
    for (const tabId of focused.tabIds) {
      const tab = this.tabs.get(tabId)
      if (tab?.kind === 'file' && sameDocumentPath(tab.path, path)) {
        return { group: focused, tab }
      }
    }
    for (const group of this.groups) {
      if (group.id === focused.id) {
        continue
      }
      for (const tabId of group.tabIds) {
        const tab = this.tabs.get(tabId)
        if (tab?.kind === 'file' && sameDocumentPath(tab.path, path)) {
          return { group, tab }
        }
      }
    }
    return null
  }

  /** A contributed editor that owns this canonical source, preferring the focused group. */
  findSourceOwner(path: string): { group: EditorGroup; tab: IdeTab } | null {
    const focused = this.getFocusedGroup()
    for (const group of [focused, ...this.groups.filter(group => group.id !== focused.id)]) {
      for (const tabId of group.tabIds) {
        const tab = this.tabs.get(tabId)
        if (
          tab &&
          (this.options.sourcePaths?.(tab) ?? tab.lifecycle?.sourcePaths?.(tab) ?? []).some(
            source => sameDocumentPath(source, path)
          )
        )
          return { group, tab }
      }
    }
    return null
  }

  /** A contributed source editor shares the canonical document with text and sibling views. */
  openSourceEditorInFocused<T extends IdeSourceDocumentTab>(
    candidate: T,
    options?: Pick<EditorDocumentInput, 'reuseAcrossGroups' | 'activate'>
  ): OpenSourceEditorResult<T> {
    try {
      const focused = this.getFocusedGroup()
      const candidates =
        options?.reuseAcrossGroups === false
          ? [focused]
          : [focused, ...this.groups.filter(group => group !== focused)]
      for (const group of candidates) {
        for (const id of group.tabIds) {
          const tab = this.tabs.get(id)
          if (
            tab?.kind === candidate.kind &&
            isSourceDocumentTab(tab) &&
            sameDocumentPath(tab.path, candidate.path)
          ) {
            if (options?.activate !== false) this.setActive(group.id, tab.id)
            tab.preview = false
            return { tab: tab as T, replaced: [], groupId: group.id }
          }
        }
      }
      this.tabs.set(candidate.id, candidate)
      focused.tabIds.push(candidate.id)
      if (options?.activate !== false) focused.activeTabId = candidate.id
      return { tab: candidate, replaced: [], groupId: focused.id }
    } finally {
      this.publish()
    }
  }

  /**
   * Open or activate a file tab in the focused group.
   * Preview replacement is per-group only.
   */
  openFileInFocused(
    path: string,
    documentId: string,
    options?: EditorTabOpenOptions & { preview?: boolean; title?: string }
  ): OpenFileTabResult {
    try {
      const group = this.getFocusedGroup()
      const existingInGroup = group.tabIds
        .map(id => this.tabs.get(id))
        .find((tab): tab is IdeFileTab => tab?.kind === 'file' && sameDocumentPath(tab.path, path))

      if (existingInGroup) {
        if (options?.activate !== false) {
          group.activeTabId = existingInGroup.id
          this.tabGroups.didActivate(existingInGroup.id)
        }
        if (options?.preview === false) {
          existingInGroup.preview = false
        }
        return { tab: existingInGroup, replaced: [], groupId: group.id }
      }

      const asPreview = options?.preview ?? true
      const replaced = asPreview ? this.replacePreviewTabs(group, options?.activate === false) : []

      const tab = createFileTab({
        readonly: options?.readonly,
        path,
        documentId,
        title: options?.title ?? titleFromPath(path),
        preview: asPreview
      })
      this.tabs.set(tab.id, tab)
      group.tabIds.push(tab.id)
      if (options?.activate !== false) group.activeTabId = tab.id
      return { tab, replaced, groupId: group.id }
    } finally {
      this.publish()
    }
  }

  /** Open or refresh a temporary, read-only Git diff preview in the focused group. */
  openDiffInFocused(
    path: string,
    patch: string,
    options: {
      staged: boolean
      originalPath?: string | null
      original?: string | null
      modified?: string | null
      texture?: import('@salplabs/ide-runtime/protocol').GitTextureDiff | null
      title?: string
    }
  ): OpenDiffTabResult {
    try {
      const group = this.getFocusedGroup()
      const existingInGroup = group.tabIds
        .map(id => this.tabs.get(id))
        .find(
          (tab): tab is IdeDiffTab =>
            tab?.kind === 'diff' &&
            sameDocumentPath(tab.path, path) &&
            tab.staged === options.staged
        )

      if (existingInGroup) {
        existingInGroup.patch = patch
        existingInGroup.originalPath = options.originalPath ?? null
        existingInGroup.original = options.original ?? null
        existingInGroup.modified = options.modified ?? null
        existingInGroup.texture = options.texture ?? null
        existingInGroup.title = options.title ?? `Diff · ${titleFromPath(path)}`
        group.activeTabId = existingInGroup.id
        this.tabGroups.didActivate(existingInGroup.id)
        return { tab: existingInGroup, replaced: [], groupId: group.id }
      }

      const tab = createDiffTab({
        path,
        patch,
        staged: options.staged,
        originalPath: options.originalPath,
        original: options.original,
        modified: options.modified,
        texture: options.texture,
        title: options.title,
        preview: true
      })

      const replaced = this.replacePreviewTabs(group)
      this.tabs.set(tab.id, tab)
      group.tabIds.push(tab.id)
      group.activeTabId = tab.id
      return { tab, replaced, groupId: group.id }
    } finally {
      this.publish()
    }
  }

  /** Feature-owned resource tabs use the same focused-group preview policy as files. */
  openEditorInFocused<T extends IdeTab & { path: string }>(
    candidate: T,
    reuse?: ((tab: T) => void) | ((tab: T) => boolean),
    options?: EditorTabOpenOptions & { preserveViewIdentity?: boolean }
  ): { tab: T; replaced: IdeTab[]; groupId: string } {
    try {
      const group = this.getFocusedGroup()
      const existing = group.tabIds
        .map(id => this.tabs.get(id))
        .find(
          tab =>
            tab?.kind === candidate.kind &&
            sameDocumentPath(tab.path, candidate.path) &&
            (!(options?.preserveViewIdentity || options?.activate === false) ||
              (tab.lifecycle?.identity(tab) ?? tab.path) ===
                (candidate.lifecycle?.identity(candidate) ?? candidate.path)) &&
            reuse?.(tab as T) !== false
        ) as T | undefined
      if (existing) {
        if (!candidate.preview) existing.preview = false
        if (options?.activate !== false) {
          group.activeTabId = existing.id
          this.tabGroups.didActivate(existing.id)
        }
        return { tab: existing, replaced: [], groupId: group.id }
      }
      const replaced = candidate.preview
        ? this.replacePreviewTabs(group, options?.activate === false)
        : []
      this.tabs.set(candidate.id, candidate)
      group.tabIds.push(candidate.id)
      if (options?.activate !== false) group.activeTabId = candidate.id
      return { tab: candidate, replaced, groupId: group.id }
    } finally {
      this.publish()
    }
  }

  /**
   * Open or activate an audio preview tab in the focused group.
   * Preview replacement is per-group only (same rules as file tabs).
   */
  openMediaInFocused(
    path: string,
    kind: 'audio',
    objectUrl: string,
    mime: string,
    options?: EditorTabOpenOptions & { preview?: boolean; title?: string }
  ): OpenMediaTabResult {
    try {
      const group = this.getFocusedGroup()
      const existingInGroup = group.tabIds
        .map(id => this.tabs.get(id))
        .find(
          (tab): tab is IdeMediaTab =>
            !!tab && tab.kind === 'audio' && sameDocumentPath(tab.path, path)
        )

      if (existingInGroup) {
        if (options?.activate !== false) {
          group.activeTabId = existingInGroup.id
          this.tabGroups.didActivate(existingInGroup.id)
        }
        if (options?.preview === false) {
          existingInGroup.preview = false
        }
        return { tab: existingInGroup, replaced: [], groupId: group.id }
      }

      const asPreview = options?.preview ?? true
      const replaced = asPreview ? this.replacePreviewTabs(group, options?.activate === false) : []

      const tab = createMediaTab({
        path,
        kind,
        objectUrl,
        mime,
        title: options?.title ?? titleFromPath(path),
        preview: asPreview
      })
      this.tabs.set(tab.id, tab)
      group.tabIds.push(tab.id)
      if (options?.activate !== false) group.activeTabId = tab.id
      return { tab, replaced, groupId: group.id }
    } finally {
      this.publish()
    }
  }

  /** Open or activate the workspace's Create Feature tab. */
  openFeatureStudioInFocused(): { tab: IdeFeatureStudioTab; replaced: IdeTab[]; groupId: string } {
    try {
      for (const group of this.groups) {
        for (const tabId of group.tabIds) {
          const tab = this.tabs.get(tabId)
          if (tab?.kind !== 'create-feature') continue
          this.focusedGroupId = group.id
          group.activeTabId = tab.id
          return { tab, replaced: [], groupId: group.id }
        }
      }
      const group = this.getFocusedGroup()
      const tab = createFeatureStudioTab()
      this.tabs.set(tab.id, tab)
      group.tabIds.push(tab.id)
      group.activeTabId = tab.id
      return { tab, replaced: [], groupId: group.id }
    } finally {
      this.publish()
    }
  }

  /** Open or activate the editor tab for one agent thread. */
  openAgentInFocused(
    threadId: string,
    title: string
  ): { tab: IdeAgentTab; replaced: IdeTab[]; groupId: string } {
    try {
      for (const group of this.groups) {
        for (const tabId of group.tabIds) {
          const tab = this.tabs.get(tabId)
          if (tab?.kind !== 'agent' || tab.threadId !== threadId) continue
          if (title) tab.title = title
          this.focusedGroupId = group.id
          group.activeTabId = tab.id
          return { tab, replaced: [], groupId: group.id }
        }
      }
      const group = this.getFocusedGroup()
      const tab = createAgentTab({ threadId, title: title || 'New thread' })
      this.tabs.set(tab.id, tab)
      group.tabIds.push(tab.id)
      group.activeTabId = tab.id
      return { tab, replaced: [], groupId: group.id }
    } finally {
      this.publish()
    }
  }

  /**
   * Show one changed file of a thread's review. An open review tab for the thread switches
   * file in place; otherwise a preview tab opens and replaces the group's previous preview.
   */
  openAgentReviewInFocused(
    threadId: string,
    file: string
  ): { tab: IdeAgentReviewTab; replaced: IdeTab[]; groupId: string } {
    try {
      for (const group of this.groups) {
        for (const tabId of group.tabIds) {
          const tab = this.tabs.get(tabId)
          if (tab?.kind !== 'agent-review' || tab.threadId !== threadId) continue
          tab.file = file
          tab.title = agentReviewTitle(file)
          this.focusedGroupId = group.id
          group.activeTabId = tab.id
          this.tabGroups.didActivate(tab.id)
          return { tab, replaced: [], groupId: group.id }
        }
      }
      const group = this.getFocusedGroup()
      const tab = createAgentReviewTab({ threadId, file })
      const replaced = this.replacePreviewTabs(group)
      this.tabs.set(tab.id, tab)
      group.tabIds.push(tab.id)
      group.activeTabId = tab.id
      return { tab, replaced, groupId: group.id }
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

  closeTab(tabId: string): CloseTabResult | null {
    try {
      this.tabGroups.invalidate(tabId)
      const tab = this.tabs.get(tabId)
      if (!tab) {
        return null
      }

      const group = this.groups.find(entry => entry.tabIds.includes(tabId))
      if (!group) {
        this.tabs.delete(tabId)
        this.tabGroups.removeTab(tabId)
        return {
          tab,
          documentOrphaned: isSourceDocumentTab(tab)
            ? !this.referencesDocument(tab.documentId)
            : true,
          removedGroupId: null
        }
      }

      this.removeTabFromGroup(group, tabId)
      this.tabs.delete(tabId)
      this.tabGroups.removeTab(tabId)

      const documentOrphaned = isSourceDocumentTab(tab)
        ? !this.referencesDocument(tab.documentId)
        : true

      let removedGroupId: string | null = null
      if (group.tabIds.length === 0 && this.groups.length > 1) {
        removedGroupId = this.removeGroup(group.id)
      }

      return { tab, documentOrphaned, removedGroupId }
    } finally {
      this.publish()
    }
  }

  /** Close every tab for a document (e.g. file deleted from disk). */
  closeDocument(documentId: string): CloseTabResult[] {
    try {
      const results: CloseTabResult[] = []
      for (const tab of this.listTabs()) {
        if (!isSourceDocumentTab(tab) || tab.documentId !== documentId) {
          continue
        }
        const result = this.closeTab(tab.id)
        if (result) {
          results.push(result)
        }
      }
      return results
    } finally {
      this.publish()
    }
  }

  /**
   * Move the focused group's active tab into a new group to the right.
   * Requires at least two tabs in the source group (otherwise there is nothing
   * left to keep the source pane useful) and fewer than {@link MAX_EDITOR_GROUPS}.
   */
  splitRight(): boolean {
    try {
      if (this.groups.length >= MAX_EDITOR_GROUPS) {
        return false
      }
      const source = this.getFocusedGroup()
      if (this.tabGroups.visibleTabs(source.id).length < 2 || !source.activeTabId) {
        return false
      }
      const active = this.tabs.get(source.activeTabId)
      if (!active) {
        return false
      }

      const target = createEmptyGroup()
      const sourceIndex = this.groups.findIndex(group => group.id === source.id)
      this.groups.splice(sourceIndex + 1, 0, target)
      this.moveTab(active.id, target.id)
      return true
    } finally {
      this.publish()
    }
  }

  /** Whether the focused group can split its active tab into a new pane. */
  canSplitRight(): boolean {
    if (this.groups.length >= MAX_EDITOR_GROUPS) {
      return false
    }
    const source = this.getFocusedGroup()
    return this.tabGroups.visibleTabs(source.id).length >= 2 && source.activeTabId != null
  }

  /**
   * Move `tabId` into a new group inserted before/after `relativeToGroupId`.
   * Unlike {@link splitRight}, works for any tab and allows a single-tab source
   * (the empty source group is removed). Same-group + sole-tab is a no-op.
   */
  splitTabBeside(tabId: string, relativeToGroupId: string, side: 'before' | 'after'): boolean {
    try {
      if (this.groups.length >= MAX_EDITOR_GROUPS) {
        return false
      }
      if (!this.tabs.has(tabId)) {
        return false
      }
      const fromGroup = this.groups.find(group => group.tabIds.includes(tabId))
      if (!fromGroup) {
        return false
      }
      this.requireGroup(relativeToGroupId)
      if (
        fromGroup.id === relativeToGroupId &&
        this.tabGroups.visibleTabs(fromGroup.id).length === 1
      ) {
        return false
      }

      const target = createEmptyGroup()
      const relativeIndex = this.groups.findIndex(group => group.id === relativeToGroupId)
      const insertAt = side === 'before' ? relativeIndex : relativeIndex + 1
      this.groups.splice(insertAt, 0, target)
      this.moveTab(tabId, target.id)
      return true
    } finally {
      this.publish()
    }
  }

  canSplitTabBeside(tabId: string, relativeToGroupId: string): boolean {
    if (this.groups.length >= MAX_EDITOR_GROUPS) {
      return false
    }
    if (!this.tabs.has(tabId)) {
      return false
    }
    const fromGroup = this.groups.find(group => group.tabIds.includes(tabId))
    if (!fromGroup) {
      return false
    }
    if (!this.groups.some(group => group.id === relativeToGroupId)) {
      return false
    }
    return !(
      fromGroup.id === relativeToGroupId && this.tabGroups.visibleTabs(fromGroup.id).length === 1
    )
  }

  /**
   * Insert an empty group before/after `relativeToGroupId` and focus it.
   * Used when opening a file from the explorer into a new split.
   */
  createGroupBeside(relativeToGroupId: string, side: 'before' | 'after'): string | null {
    try {
      if (this.groups.length >= MAX_EDITOR_GROUPS) {
        return null
      }
      this.requireGroup(relativeToGroupId)
      const target = createEmptyGroup()
      const relativeIndex = this.groups.findIndex(group => group.id === relativeToGroupId)
      const insertAt = side === 'before' ? relativeIndex : relativeIndex + 1
      this.groups.splice(insertAt, 0, target)
      this.focusedGroupId = target.id
      return target.id
    } finally {
      this.publish()
    }
  }

  canCreateGroupBeside(): boolean {
    return this.groups.length < MAX_EDITOR_GROUPS
  }

  /** Replace the preview URL for an open image/audio tab (revokes the previous blob URL). */
  updateMediaObjectUrl(path: string, objectUrl: string): boolean {
    try {
      let updated = false
      for (const tab of this.tabs.values()) {
        if (tab.lifecycle?.updatePreview?.(tab, path, objectUrl)) {
          updated = true
          continue
        }
        if (tab.kind !== 'audio' || !sameDocumentPath(tab.path, path)) {
          continue
        }
        if (tab.objectUrl.startsWith('blob:')) {
          URL.revokeObjectURL(tab.objectUrl)
        }
        tab.objectUrl = objectUrl
        updated = true
      }
      return updated
    } finally {
      this.publish()
    }
  }

  /** Remap tab paths after a file/folder rename (exact match or under `from/`). */
  remapPath(from: string, to: string): void {
    try {
      const changed: string[] = []
      for (const tab of this.tabs.values()) {
        if (!isSourceDocumentTab(tab) && !tab.lifecycle && tab.kind !== 'audio') {
          continue
        }
        const paths = [
          tab.path,
          tab.featureSlot?.memberPath,
          ...(tab.lifecycle?.sourcePaths?.(tab) ?? [])
        ]
        if (paths.some(path => path && documentPathSuffix(path, from) !== null))
          changed.push(tab.id)
        const suffix = documentPathSuffix(tab.path, from)
        if (suffix !== null) {
          tab.path = suffix === '' ? to : `${to}${suffix}`
          tab.title = tab.presentation?.titlePrefix
            ? `${tab.presentation.titlePrefix} · ${titleFromPath(tab.path)}`
            : titleFromPath(tab.path)
        }
        tab.lifecycle?.remapPath?.(tab, from, to)
        if (tab.featureSlot?.memberPath) {
          const memberSuffix = documentPathSuffix(tab.featureSlot.memberPath, from)
          if (memberSuffix !== null) tab.featureSlot.memberPath = `${to}${memberSuffix}`
        }
      }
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
      const sourcePane = this.groups.find(group => group.tabIds.includes(tabId))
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
        if (this.tabGroups.get(targetTabGroupId)?.paneId !== toGroupId)
          throw new Error('The target tab group is not in this editor pane')
        this.tabGroups.moveInto(tabId, targetTabGroupId, insertion)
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
  private relocateTabs(
    tabIds: readonly string[],
    toGroupId: string,
    index?: number,
    activeId = tabIds[0]
  ): void {
    try {
      if (!tabIds.length) return
      const target = this.requireGroup(toGroupId)
      const source = this.groups.find(group => group.tabIds.includes(tabIds[0]!))
      if (!source || tabIds.some(id => !source.tabIds.includes(id)))
        throw new Error('Moved tabs must belong to one editor pane')
      const moving = new Set(tabIds)
      const insertion = Math.max(0, Math.min(index ?? target.tabIds.length, target.tabIds.length))
      const removedBefore =
        source === target
          ? source.tabIds.slice(0, insertion).filter(id => moving.has(id)).length
          : 0
      const remaining = source.tabIds.filter(id => !moving.has(id))
      source.tabIds.splice(0, source.tabIds.length, ...remaining)
      target.tabIds.splice(Math.max(0, insertion - removedBefore), 0, ...tabIds)
      if (source !== target && source.activeTabId && moving.has(source.activeTabId)) {
        source.activeTabId = remaining[0] ?? null
        if (source.activeTabId) this.tabGroups.didActivate(source.activeTabId)
      }
      if (activeId && source !== target) {
        target.activeTabId = activeId
        this.focusedGroupId = toGroupId
      }
      if (!source.tabIds.length && this.groups.length > 1) this.removeGroup(source.id)
    } finally {
      this.publish()
    }
  }

  clear(): void {
    try {
      const remaining = this.listTabs()
      while (remaining.length) {
        const tab = remaining.shift()!
        tab.lifecycle?.release?.(tab, remaining)
        if (
          tab.kind === 'audio' &&
          tab.objectUrl.startsWith('blob:') &&
          !remaining.some(other => other.kind === 'audio' && other.objectUrl === tab.objectUrl) &&
          typeof URL !== 'undefined'
        ) {
          URL.revokeObjectURL(tab.objectUrl)
        }
      }
      this.tabs.clear()
      this.tabGroups.clear()
      this.groups.splice(0, this.groups.length, createEmptyGroup())
      this.focusedGroupId = this.groups[0]!.id
      this.clearDocuments()
    } finally {
      this.publish()
    }
  }

  private requireGroup(id: string): EditorGroup {
    const group = this.groups.find(entry => entry.id === id)
    if (!group) {
      throw new Error(`No editor group with id ${id}`)
    }
    return group
  }

  private replacePreviewTabs(group: EditorGroup, preserveActive = false): IdeTab[] {
    try {
      const replaced = group.tabIds.flatMap(id => {
        const tab = this.tabs.get(id)
        if (!tab?.preview || (preserveActive && id === group.activeTabId)) return []
        // Replacement is a canonical command. Recheck authoritative resource state
        // here even when no presentation/effect has observed the preceding edit.
        if (this.options.isDirty?.(id)) {
          this.pinTab(id)
          return []
        }
        return [tab]
      })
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
    } finally {
      this.publish()
    }
  }

  private removeTabFromGroup(group: EditorGroup, tabId: string): void {
    try {
      const index = group.tabIds.indexOf(tabId)
      if (index >= 0) {
        group.tabIds.splice(index, 1)
      }
      if (group.activeTabId === tabId) {
        group.activeTabId = group.tabIds[Math.min(index, group.tabIds.length - 1)] ?? null
        if (group.activeTabId) this.tabGroups.didActivate(group.activeTabId)
      }
    } finally {
      this.publish()
    }
  }

  private removeGroup(groupId: string): string {
    try {
      const index = this.groups.findIndex(group => group.id === groupId)
      if (index < 0 || this.groups.length <= 1) {
        return groupId
      }
      this.groups.splice(index, 1)
      if (this.focusedGroupId === groupId) {
        const next = this.groups[Math.min(index, this.groups.length - 1)]!
        this.focusedGroupId = next.id
      }
      return groupId
    } finally {
      this.publish()
    }
  }
}

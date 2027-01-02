import { createContext, type Accessor } from '@solidjs/signals'
import { createTabId, type EditorTab } from './editorTabs'
import type { EditorGroupStore } from './editorGroups'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'

export type TabGroupRecord = {
  id: string
  paneId: string
  label: string
  featureKey: string | null
  /** Stable bookmark identity survives reuse of another canonical group record. */
  savedGroupId?: string
  tabIds: string[]
  expanded: boolean
  /** Most recently active first, capped at the two icons shown when collapsed. */
  recentTabIds: string[]
}
/** An explicit membership edit, independent of opening, recovery and whole-group closure. */
export type TabGroupMembershipChange = {
  group: TabGroupRecord
  tabs: EditorTab[]
  activeTabId: string | null
  isCurrent(): boolean
}
export type TabGroupSection = {
  /** The id of the group, or of the only tab if there is no group. */
  id: string
  group: TabGroupRecord | null
  tabs: EditorTab[]
  collapsed: boolean
}
export type SerializedTabGroup = TabGroupRecord
/** The feature that a tab without a group was opened for. */
type TabGroupContext = { id: string; key: string | null; label: string }

export class TabGroups {
  constructor(private readonly store: EditorGroupStore) {}

  private readonly records = new Map<string, TabGroupRecord>()
  private readonly contexts = new Map<string, { key: string | null; label: string }>()
  private readonly pending = new Map<string, symbol>()
  private layout = new AbortController()
  private readonly membershipListeners = new Set<
    (change: TabGroupMembershipChange, restored: boolean) => void
  >()
  private readonly closingGroups = new Map<string, number>()
  read() {
    const { tabGroups, contexts } = this.store.read()
    return { groups: tabGroups, contexts }
  }

  selectedFeatures(): TabGroupContext[] {
    return [...this.contexts].map(([id, context]) => ({ id, ...context }))
  }

  onMembershipChange(
    listener: (change: TabGroupMembershipChange, restored: boolean) => void
  ): () => void {
    this.membershipListeners.add(listener)
    return () => this.membershipListeners.delete(listener)
  }

  private membershipSnapshot(record: TabGroupRecord): TabGroupMembershipChange | null {
    if (!record.savedGroupId || !record.tabIds.length) return null
    const group = { ...record, tabIds: [...record.tabIds], recentTabIds: [...record.recentTabIds] }
    const tabs = group.tabIds.flatMap(id => this.store.getTab(id) ?? [])
    if (tabs.length !== group.tabIds.length) return null
    const activeTabId = this.store.getGroup(group.paneId)?.activeTabId ?? null
    const layout = this.layout.signal
    return { group, tabs, activeTabId, isCurrent: () => !layout.aborted }
  }

  /** Portable-layout consumers can retain this snapshot after closure, but never across recovery. */
  captureMembership(groupId: string): TabGroupMembershipChange | null {
    const record = this.records.get(groupId)
    return record ? this.membershipSnapshot(record) : null
  }

  private membershipChanged(record: TabGroupRecord, restored = false): void {
    const snapshot = this.membershipSnapshot(record)
    if (snapshot) for (const listener of this.membershipListeners) listener(snapshot, restored)
  }

  /** Closing an entire group keeps its saved layout; closing a member edits it. */
  beginClose(tabIds: readonly string[]): () => void {
    const layout = this.layout.signal
    const closing = new Set(tabIds)
    const ids = this.list()
      .filter(group => group.tabIds.every(id => closing.has(id)))
      .map(group => group.id)
    for (const id of ids) this.closingGroups.set(id, (this.closingGroups.get(id) ?? 0) + 1)
    return () => {
      if (layout.aborted) return
      for (const id of ids) {
        const remaining = (this.closingGroups.get(id) ?? 1) - 1
        if (remaining) this.closingGroups.set(id, remaining)
        else this.closingGroups.delete(id)
      }
    }
  }

  groupForTab(tabId: string): TabGroupRecord | null {
    for (const group of this.records.values()) if (group.tabIds.includes(tabId)) return group
    return null
  }

  get(groupId: string): TabGroupRecord | null {
    return this.records.get(groupId) ?? null
  }

  list(paneId?: string): TabGroupRecord[] {
    return [...this.records.values()].filter(group => !paneId || group.paneId === paneId)
  }

  slotId(tabId: string): string {
    return this.groupForTab(tabId)?.id ?? tabId
  }

  memberTabIds(tabId: string): string[] {
    return (
      this.groupForTab(tabId)?.tabIds.slice() ??
      (this.store.paneForTab(tabId) && this.store.getTab(tabId) ? [tabId] : [])
    )
  }

  closeTabIds(tabId: string): string[] {
    const group = this.groupForTab(tabId)
    return group && !group.expanded ? [...group.tabIds] : this.store.getTab(tabId) ? [tabId] : []
  }

  invalidate(tabId: string): void {
    this.pending.delete(this.slotId(tabId))
  }

  memberPath(tabId: string): string {
    const tab = this.store.getTab(tabId)
    return tab ? this.store.descriptions.tabGroupMemberPath(tab) : ''
  }

  groupKey(tabId: string): string | null {
    const group = this.groupForTab(tabId)
    return group ? group.featureKey : (this.contexts.get(tabId)?.key ?? null)
  }

  isDirtyNow(tabId: string): boolean {
    return this.memberTabIds(tabId).some(id => this.store.isDirtyNow(id))
  }

  private create(
    paneId: string,
    tabIds: string[],
    input: Partial<Pick<TabGroupRecord, 'id' | 'label' | 'featureKey' | 'expanded'>> = {}
  ) {
    const record: TabGroupRecord = {
      id: input.id && !this.records.has(input.id) ? input.id : createTabId(),
      paneId,
      label: input.label ?? 'Tab Group',
      featureKey: input.featureKey ?? null,
      tabIds,
      expanded: input.expanded ?? false,
      recentTabIds: [tabIds[0]!]
    }
    this.records.set(record.id, record)
    for (const id of tabIds) this.contexts.delete(id)
    return record
  }

  selectGroup(tabId: string, featureKey: string | null, label?: string): void {
    const tab = this.store.getTab(tabId)
    if (!tab || !this.store.paneForTab(tabId)) return
    this.invalidate(tabId)
    const group = this.groupForTab(tabId)
    if (group) {
      group.featureKey = featureKey
      group.label = label || (featureKey ? group.label : 'Tab Group')
      this.recordActivation(tabId)
    } else if (featureKey)
      this.contexts.set(tabId, { key: featureKey, label: label || 'Tab Group' })
    else {
      this.contexts.delete(tabId)
      delete tab.groupMemberPath
    }
    this.store.publish()
  }

  toggleExpanded(groupId: string): void {
    const group = this.records.get(groupId)
    if (!group) return
    group.expanded = !group.expanded
    this.store.publish()
  }

  rename(groupId: string, label: string): boolean {
    const group = this.records.get(groupId)
    const name = label.trim()
    if (!group || group.featureKey || !name || name.length > 1024) return false
    group.label = name
    this.store.publish()
    return true
  }

  linkSaved(groupId: string, savedGroupId: string | null): boolean {
    const group = this.records.get(groupId)
    if (!group || (savedGroupId !== null && (!savedGroupId || savedGroupId.length > 1024)))
      return false
    if (savedGroupId === null) delete group.savedGroupId
    else group.savedGroupId = savedGroupId
    this.store.publish()
    return true
  }

  recordActivation(tabId: string): void {
    const record = this.groupForTab(tabId)
    if (!record) return
    record.recentTabIds = [
      tabId,
      ...record.recentTabIds.filter(id => id !== tabId && record.tabIds.includes(id))
    ].slice(0, 2)
  }

  renderSections(paneId: string): TabGroupSection[] {
    const pane = this.store.getGroup(paneId)
    if (!pane) return []
    const hidden = this.store.hiddenPresentationTabs()
    const ids = hidden.size ? pane.tabIds.filter(id => !hidden.has(id)) : pane.tabIds
    return sectionsOf(
      ids,
      pane.activeTabId,
      indexGroups(this.store.presentTabGroups(this.list(paneId), hidden)),
      id => this.store.getTab(id)
    )
  }

  visibleTabs(paneId: string): EditorTab[] {
    return this.renderSections(paneId).flatMap(section => section.tabs)
  }

  /** Prefer a retained view in the current group before another group with the same source. */
  activatePath(
    path: string,
    kind?: EditorTab['kind'],
    options?: { groupedOnly?: boolean }
  ): string | null {
    for (const pane of this.store.focusedFirst()) {
      const activeGroup = pane.activeTabId ? this.groupForTab(pane.activeTabId) : null
      const ids = [pane.activeTabId, ...(activeGroup?.tabIds ?? []), ...pane.tabIds].filter(
        (id): id is string => !!id
      )
      for (const id of new Set(ids)) {
        const tab = this.store.getTab(id)
        if (
          !tab ||
          tab.kind === 'agent' ||
          tab.kind === 'diff' ||
          (kind && tab.kind !== kind) ||
          (options?.groupedOnly && !this.groupForTab(id))
        )
          continue
        if (!sameDocumentPath(this.store.descriptions.tabGroupMemberPath(tab), path)) continue
        this.store.setActive(pane.id, tab.id)
        return tab.id
      }
    }
    return null
  }

  /** Select an already retained canonical view exactly, preserving its owning group. */
  activateMember(sourceTabId: string, targetTabId: string): boolean {
    if (!this.store.paneForTab(sourceTabId) || !this.store.getTab(sourceTabId)) return false
    const owner = this.store.paneForTab(targetTabId)
    if (!owner || !this.store.getTab(targetTabId)) return false
    this.store.setActive(owner.id, targetTabId)
    return true
  }

  detach(tabId: string): void {
    try {
      this.detachMember(tabId, true)
    } finally {
      this.store.publish()
    }
  }

  private detachMember(tabId: string, notify: boolean): void {
    this.invalidate(tabId)
    const record = this.groupForTab(tabId)
    this.contexts.delete(tabId)
    const tab = this.store.getTab(tabId)
    if (tab) delete tab.groupMemberPath
    if (!record) return
    record.tabIds = record.tabIds.filter(id => id !== tabId)
    record.recentTabIds = record.recentTabIds.filter(id => id !== tabId)
    if (record.tabIds.length < 2) {
      this.records.delete(record.id)
      record.recentTabIds = []
      for (const remaining of record.tabIds) {
        this.contexts.delete(remaining)
        const retained = this.store.getTab(remaining)
        if (retained) delete retained.groupMemberPath
      }
    } else if (!record.recentTabIds.length) record.recentTabIds = [record.tabIds[0]!]
    if (notify) this.membershipChanged(record)
  }

  removeTab(tabId: string): void {
    const record = this.groupForTab(tabId)
    this.detachMember(tabId, !record || !this.closingGroups.has(record.id))
  }

  didMove(tabId: string, paneId: string): void {
    const record = this.groupForTab(tabId)
    if (!record) return
    record.paneId = paneId
    const pane = this.store.getGroup(paneId)
    if (pane) {
      const members = new Set(record.tabIds)
      record.tabIds = pane.tabIds.filter(id => members.has(id))
    }
    this.membershipChanged(record)
  }

  /** A renamed source changes the portable views even when membership is unchanged. */
  didRemapPaths(tabIds: readonly string[]): void {
    const groups = new Set(tabIds.flatMap(id => this.groupForTab(id) ?? []))
    for (const group of groups) this.membershipChanged(group)
  }

  /** A center drop appends to the target, creating a group for a standalone tab. */
  merge(tabId: string, targetTabId: string): boolean {
    if (tabId === targetTabId || !this.store.getTab(tabId) || !this.store.getTab(targetTabId))
      return false
    const target = this.groupForTab(targetTabId)
    if (target && this.groupForTab(tabId) === target) return false
    const pane = this.store.paneForTab(targetTabId)!
    const insertion =
      Math.max(...(target?.tabIds ?? [targetTabId]).map(id => pane.tabIds.indexOf(id))) + 1
    return this.moveInto(tabId, target ?? targetTabId, insertion)
  }

  moveInto(tabId: string, destination: TabGroupRecord | string, insertion: number): boolean {
    let target = typeof destination === 'string' ? null : destination
    const paneId =
      typeof destination === 'string' ? this.store.paneForTab(destination)!.id : destination.paneId
    const source = this.groupForTab(tabId)
    const moving = source && !source.expanded ? [...source.tabIds] : [tabId]
    this.invalidate(tabId)
    if (!target || source !== target) {
      for (const id of moving) this.detachMember(id, !!source?.expanded)
      if (target?.featureKey) {
        target.featureKey = null
        target.label = 'Tab Group'
      }
    }
    this.store.relocateTabs(moving, paneId, insertion)
    if (typeof destination === 'string')
      target = this.create(paneId, [destination, ...moving], { expanded: true })
    if (!target) return false
    for (const id of moving) {
      this.contexts.delete(id)
      if (!target.tabIds.includes(id)) target.tabIds.push(id)
    }
    this.store.pinTab(tabId)
    this.didMove(tabId, paneId)
    this.store.setActive(paneId, tabId)
    return true
  }

  async switchMember(
    tabId: string,
    open: (isCurrent: () => boolean) => Promise<string | null> | string | null,
    isCurrent: () => boolean = () => true,
    requestedPath?: string,
    options: { activate?: boolean } = {}
  ): Promise<boolean> {
    try {
      const pane = this.store.paneForTab(tabId)
      const anchor = this.store.getTab(tabId)
      if (!pane || !anchor) return false
      const slotId = this.slotId(tabId)
      const previousActive = pane.activeTabId
      const featureKey = this.groupKey(tabId)
      const token = Symbol()
      this.pending.set(slotId, token)
      this.store.pinTab(tabId)
      const current = () =>
        isCurrent() &&
        this.store.getTab(tabId) === anchor &&
        this.store.paneForTab(tabId)?.id === pane.id &&
        this.slotId(tabId) === slotId &&
        this.groupKey(tabId) === featureKey &&
        this.pending.get(slotId) === token
      try {
        const openedId = await open(current)
        if (!openedId || !current()) return false
        let member = this.store.getTab(openedId)
        if (!member || member.kind === 'diff' || member.kind === 'agent') return false
        const memberPath = requestedPath ?? this.store.descriptions.tabGroupMemberPath(member)
        const identity = this.store.descriptions.tabIdentity(member)
        const owningGroup = this.groupForTab(member.id)
        const currentGroup = this.groupForTab(tabId)
        if (owningGroup && owningGroup !== currentGroup)
          return options.activate !== false && this.activateMember(tabId, member.id)
        const retained =
          owningGroup === currentGroup && owningGroup
            ? member
            : this.memberTabIds(tabId)
                .map(id => this.store.getTab(id)!)
                .find(
                  tab =>
                    this.store.descriptions.tabIdentity(tab) === identity &&
                    sameDocumentPath(this.store.descriptions.tabGroupMemberPath(tab), memberPath)
                )
        if (retained) member = retained
        else if (this.store.paneForTab(member.id)?.id !== pane.id)
          this.store.relocateTabs([member.id], pane.id)
        if (member.id === tabId) {
          if (options.activate !== false) this.store.setActive(pane.id, tabId)
          return true
        }
        const context = this.contexts.get(tabId)
        const record =
          currentGroup ??
          this.create(pane.id, [tabId, member.id], { featureKey, label: context?.label })
        this.contexts.delete(member.id)
        if (!record.tabIds.includes(member.id)) record.tabIds.push(member.id)
        member.groupMemberPath = memberPath
        this.store.pinTab(member.id)
        if (options.activate !== false) this.store.setActive(pane.id, member.id)
        else if (
          previousActive &&
          pane.activeTabId !== previousActive &&
          pane.tabIds.includes(previousActive)
        )
          this.store.setActive(pane.id, previousActive)
        this.membershipChanged(record)
        return true
      } finally {
        if (this.pending.get(slotId) === token) this.pending.delete(slotId)
      }
    } finally {
      this.store.publish()
    }
  }

  /** Assemble saved membership after every requested view has opened successfully. */
  assemble(
    tabIds: readonly string[],
    input: {
      id?: string
      label: string
      featureKey: string | null
      expanded: boolean
      activeTabId?: string
      recentTabIds?: readonly string[]
    }
  ): TabGroupRecord | null {
    try {
      const members = [...new Set(tabIds)]
      if (
        members.length < 2 ||
        members.some(id => !this.store.paneForTab(id) || !this.store.getTab(id))
      )
        return null
      const pane = this.store.paneForTab(members[0]!)!
      const paneId = pane.id
      const existing = this.groupForTab(members[0]!)
      const reuse =
        existing &&
        existing.tabIds.length === members.length &&
        members.every(id => existing.tabIds.includes(id))
      const partiallyMoved = new Set<TabGroupRecord>()
      if (!reuse) {
        for (const id of members) {
          const source = this.groupForTab(id)
          if (
            source?.savedGroupId &&
            source.savedGroupId !== input.id &&
            source.tabIds.some(member => !members.includes(member))
          )
            partiallyMoved.add(source)
        }
        // Detaching can dissolve a group and reset the path of its remaining member too.
        const views = members.map(id => this.store.getTab(id)!)
        const paths = views.map(tab => tab.groupMemberPath)
        for (const id of members) this.detachMember(id, false)
        for (const [index, path] of paths.entries()) if (path) views[index]!.groupMemberPath = path
        for (const id of members)
          if (this.store.paneForTab(id) !== pane) this.store.relocateTabs([id], paneId)
      }
      const insertion = Math.min(...members.map(id => pane.tabIds.indexOf(id)))
      this.store.relocateTabs(members, paneId, insertion)
      const record = reuse ? existing : this.create(paneId, members, input)
      record.expanded = input.expanded
      record.label = input.label
      record.featureKey = input.featureKey
      record.tabIds = members
      record.recentTabIds = [...new Set(input.recentTabIds ?? [])]
        .filter(id => members.includes(id))
        .slice(0, 2)
      if (!reuse) this.store.pinTab(members[0]!)
      this.store.setActive(
        paneId,
        input.activeTabId && members.includes(input.activeTabId) ? input.activeTabId : members[0]!
      )
      for (const source of partiallyMoved.values()) this.membershipChanged(source)
      return record
    } finally {
      this.store.publish()
    }
  }

  snapshot(): SerializedTabGroup[] {
    return this.list().map(group => ({
      ...group,
      tabIds: [...group.tabIds],
      recentTabIds: [...group.recentTabIds]
    }))
  }

  clear(): void {
    this.reset()
    this.store.publish()
  }

  private reset() {
    this.layout.abort()
    this.layout = new AbortController()
    this.closingGroups.clear()
    this.pending.clear()
    this.contexts.clear()
    this.records.clear()
  }

  normalize(serialized: readonly SerializedTabGroup[]): void {
    this.reset()
    const occupied = new Set<string>()
    for (const input of serialized) {
      if (
        !input ||
        typeof input.id !== 'string' ||
        !input.id ||
        typeof input.paneId !== 'string' ||
        typeof input.label !== 'string' ||
        !input.label ||
        input.label.length > 1024 ||
        !(input.featureKey === null || typeof input.featureKey === 'string') ||
        !(
          input.savedGroupId === undefined ||
          (typeof input.savedGroupId === 'string' &&
            !!input.savedGroupId &&
            input.savedGroupId.length <= 1024)
        ) ||
        !Array.isArray(input.tabIds) ||
        !Array.isArray(input.recentTabIds) ||
        typeof input.expanded !== 'boolean'
      )
        continue
      const pane = this.store.getGroup(input.paneId)
      if (!pane || this.records.has(input.id)) continue
      const tabIds = [...new Set(input.tabIds)].filter(
        id =>
          typeof id === 'string' &&
          pane.tabIds.includes(id) &&
          this.store.getTab(id) &&
          !occupied.has(id)
      )
      if (tabIds.length < 2) continue
      const active = pane.activeTabId && tabIds.includes(pane.activeTabId) ? pane.activeTabId : null
      const recent = [...new Set([active, ...input.recentTabIds, ...tabIds])]
        .filter((id): id is string => typeof id === 'string' && tabIds.includes(id))
        .slice(0, 2)
      const record = { ...input, tabIds, recentTabIds: recent }
      this.records.set(record.id, record)
      this.membershipChanged(record, true)
      for (const id of tabIds) occupied.add(id)
    }
    for (const pane of this.store.panes)
      for (const id of pane.tabIds) {
        if (!occupied.has(id)) {
          const tab = this.store.getTab(id)
          if (tab) delete tab.groupMemberPath
        }
      }
  }
}

export const TabGroupsKey = createContext<Accessor<TabGroups> | null>(null)

export function indexGroups(groups: readonly TabGroupRecord[]) {
  const byTab = new Map<string, TabGroupRecord>()
  for (const group of groups) for (const id of group.tabIds) byTab.set(id, group)
  return byTab
}

/** Pane order determines both the position of a group and the order of its expanded tabs. */
export function sectionsOf(
  ids: readonly string[],
  active: string | null,
  byTab: ReadonlyMap<string, TabGroupRecord>,
  getTab: (id: string) => EditorTab | undefined
) {
  const grouped = new Map<string, TabGroupSection>()
  const sections: TabGroupSection[] = []
  for (const id of ids) {
    const tab = getTab(id)
    if (!tab) continue
    const group = byTab.get(id)
    if (!group) {
      sections.push({ id, group: null, tabs: [tab], collapsed: false })
      continue
    }
    let section = grouped.get(group.id)
    if (!section) {
      section = { id: group.id, group, tabs: [], collapsed: !group.expanded }
      grouped.set(group.id, section)
      sections.push(section)
      if (!group.expanded) {
        const selected =
          active && byTab.get(active) === group
            ? active
            : (group.recentTabIds[0] ?? group.tabIds[0]!)
        const representative = getTab(selected)
        if (representative) section.tabs.push(representative)
      }
    }
    if (group.expanded) section.tabs.push(tab)
  }
  return sections
}

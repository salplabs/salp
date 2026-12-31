import { createContext, createSignal, runWithOwner, type Accessor } from '@solidjs/signals'
import { createTabId, type IdeTab, type IdeTabFeatureSlot } from './ideTabs'
import type { EditorGroup } from './ideGroups'
import { sameDocumentPath } from './documentIdentity'
import { isRecoveryPath } from './editorTabRecovery'
import { keepUnchanged, sameContents } from '~/utils/publication'

/** A selected source can differ from a composite editor's primary owner. */
export function tabGroupMemberPath(tab: IdeTab): string {
  return (
    tab.featureSlot?.memberPath ?? tab.lifecycle?.viewPath?.(tab) ?? ('path' in tab ? tab.path : '')
  )
}
function viewIdentity(tab: IdeTab): string {
  return tab.lifecycle?.identity(tab) ?? JSON.stringify([tab.kind, 'path' in tab ? tab.path : ''])
}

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
  tabs: IdeTab[]
  activeTabId: string | null
  isCurrent(): boolean
}
export type TabGroupSection = {
  /** The id of the group, or of the only tab if there is no group. */
  id: string
  group: TabGroupRecord | null
  tabs: IdeTab[]
  collapsed: boolean
}
export type SerializedTabGroup = TabGroupRecord
/** The feature that a tab without a group was opened for. */
type TabGroupContext = { id: string; key: string | null; label: string }

type TabGroupStore = {
  changed?(): void
  presentGroups?(groups: SerializedTabGroup[]): SerializedTabGroup[]
  presentTabIds?(tabIds: readonly string[]): readonly string[]
  groups(): readonly EditorGroup[]
  focusedPane(): string
  getTab(id: string): IdeTab | undefined
  activate(paneId: string, tabId: string): void
  pin(tabId: string): unknown
  move(tabIds: readonly string[], paneId: string, index?: number): void
  isDirty?(tabId: string): boolean
}

/** First-class workspace groups own membership; canonical tabs retain resources and editor state. */
export class TabGroups {
  private readonly records = new Map<string, TabGroupRecord>()
  private readonly membership = new Map<string, string>()
  private readonly contexts = new Map<string, { key: string | null; label: string }>()
  private readonly pending = new Map<string, number>()
  private request = 0
  private membershipGeneration = 0
  private readonly membershipListeners = new Set<(change: TabGroupMembershipChange) => void>()
  private readonly closingGroups = new Map<string, number>()
  private published: { groups: SerializedTabGroup[]; contexts: TabGroupContext[] } = {
    groups: [],
    contexts: []
  }
  private readonly nativeState = createSignal(this.published)
  readonly read = this.nativeState[0]
  private publish(): void {
    const before = this.published
    const groups = this.snapshot()
    const next = {
      groups: keepUnchanged(
        before.groups,
        this.store.presentGroups?.(groups) ?? groups,
        'tabIds',
        'recentTabIds'
      ),
      contexts: keepUnchanged(
        before.contexts,
        [...this.contexts].map(([id, context]) => ({ id, ...context }))
      )
    }
    if (!sameContents(before, next)) {
      this.published = next
      runWithOwner(null, () => this.nativeState[1](next))
    }
    this.store.changed?.()
  }
  constructor(private readonly store: TabGroupStore) {}

  /** Republish membership after an owning pane reveals a prepared group. */
  refreshPresentation(): void {
    this.publish()
  }

  onMembershipChange(listener: (change: TabGroupMembershipChange) => void): () => void {
    this.membershipListeners.add(listener)
    return () => this.membershipListeners.delete(listener)
  }

  private membershipSnapshot(record: TabGroupRecord): TabGroupMembershipChange | null {
    if (!record.savedGroupId || !record.tabIds.length) return null
    const group = { ...record, tabIds: [...record.tabIds], recentTabIds: [...record.recentTabIds] }
    const tabs = group.tabIds.flatMap(id => this.store.getTab(id) ?? [])
    if (tabs.length !== group.tabIds.length) return null
    const activeTabId =
      this.store.groups().find(pane => pane.id === group.paneId)?.activeTabId ?? null
    const generation = this.membershipGeneration
    return { group, tabs, activeTabId, isCurrent: () => generation === this.membershipGeneration }
  }

  /** Portable-layout consumers can retain this snapshot after closure, but never across recovery. */
  captureMembership(groupId: string): TabGroupMembershipChange | null {
    const record = this.records.get(groupId)
    return record ? this.membershipSnapshot(record) : null
  }

  private membershipChanged(record: TabGroupRecord): void {
    const snapshot = this.membershipSnapshot(record)
    if (snapshot) for (const listener of this.membershipListeners) listener(snapshot)
  }

  /** Closing an entire group keeps its saved layout; closing a member edits it. */
  beginClose(tabIds: readonly string[]): () => void {
    const generation = this.membershipGeneration
    const closing = new Set(tabIds)
    const ids = this.list()
      .filter(group => group.tabIds.every(id => closing.has(id)))
      .map(group => group.id)
    for (const id of ids) this.closingGroups.set(id, (this.closingGroups.get(id) ?? 0) + 1)
    return () => {
      if (generation !== this.membershipGeneration) return
      for (const id of ids) {
        const remaining = (this.closingGroups.get(id) ?? 1) - 1
        if (remaining) this.closingGroups.set(id, remaining)
        else this.closingGroups.delete(id)
      }
    }
  }

  private owner(tabId: string): EditorGroup | undefined {
    return this.store.groups().find(group => group.tabIds.includes(tabId))
  }

  groupForTab(tabId: string): TabGroupRecord | null {
    const id = this.membership.get(tabId)
    return id ? (this.records.get(id) ?? null) : null
  }

  get(groupId: string): TabGroupRecord | null {
    return this.records.get(groupId) ?? null
  }

  list(paneId?: string): TabGroupRecord[] {
    return [...this.records.values()].filter(group => !paneId || group.paneId === paneId)
  }

  slotId(tabId: string): string {
    return this.membership.get(tabId) ?? tabId
  }

  memberTabIds(tabId: string): string[] {
    return (
      this.groupForTab(tabId)?.tabIds.slice() ??
      (this.owner(tabId) && this.store.getTab(tabId) ? [tabId] : [])
    )
  }

  closeTabIds(tabId: string): string[] {
    const group = this.groupForTab(tabId)
    return group && !group.expanded ? [...group.tabIds] : this.store.getTab(tabId) ? [tabId] : []
  }

  invalidate(tabId: string): void {
    try {
      this.pending.delete(this.slotId(tabId))
    } finally {
      this.publish()
    }
  }

  memberPath(tabId: string): string {
    const tab = this.store.getTab(tabId)
    return tab ? tabGroupMemberPath(tab) : ''
  }

  groupKey(tabId: string): string | null {
    const group = this.groupForTab(tabId)
    return group ? group.featureKey : (this.contexts.get(tabId)?.key ?? null)
  }

  isDirty(tabId: string): boolean {
    return this.memberTabIds(tabId).some(id => this.store.isDirty?.(id))
  }

  private project(record: TabGroupRecord): void {
    try {
      for (const id of record.tabIds) {
        const tab = this.store.getTab(id)
        if (!tab) continue
        const memberPath = tabGroupMemberPath(tab)
        tab.featureSlot = {
          id: record.id,
          groupKey: record.featureKey,
          groupLabel: record.label,
          memberPath,
          selected: record.recentTabIds[0] === id
        }
      }
    } finally {
      this.publish()
    }
  }

  private create(
    tabId: string,
    input: {
      label?: string
      featureKey?: string | null
      expanded?: boolean
      id?: string
      members?: readonly string[]
    } = {}
  ): TabGroupRecord | null {
    try {
      const owner = this.owner(tabId)
      const members = [...new Set([tabId, ...(input.members ?? [])])].filter(
        id => owner?.tabIds.includes(id) && this.store.getTab(id)
      )
      if (!owner || members.length < 2) return null
      const record: TabGroupRecord = {
        id: input.id ?? createTabId(),
        paneId: owner.id,
        label: input.label ?? 'Tab Group',
        featureKey: input.featureKey ?? null,
        tabIds: members,
        expanded: input.expanded ?? false,
        recentTabIds: [tabId]
      }
      this.records.set(record.id, record)
      for (const id of members) {
        this.membership.set(id, record.id)
        this.contexts.delete(id)
      }
      this.project(record)
      return this.records.get(record.id)!
    } finally {
      this.publish()
    }
  }

  selectGroup(tabId: string, featureKey: string | null, label?: string): void {
    try {
      this.invalidate(tabId)
      const record = this.groupForTab(tabId)
      if (record) {
        record.featureKey = featureKey
        record.label = label || (featureKey ? record.label : 'Tab Group')
        this.didActivate(tabId)
        return
      }
      const tab = this.store.getTab(tabId)
      if (!tab || !this.owner(tabId)) return
      if (!featureKey) {
        this.contexts.delete(tabId)
        delete tab.featureSlot
        return
      }
      this.contexts.set(tabId, { key: featureKey, label: label || 'Tab Group' })
      tab.featureSlot = {
        id: tabId,
        groupKey: featureKey,
        ...(label ? { groupLabel: label } : {}),
        memberPath: tabGroupMemberPath(tab),
        selected: true
      }
    } finally {
      this.publish()
    }
  }

  toggleExpanded(groupId: string): void {
    try {
      const record = this.records.get(groupId)
      if (record) record.expanded = !record.expanded
    } finally {
      this.publish()
    }
  }

  rename(groupId: string, label: string): boolean {
    try {
      const record = this.records.get(groupId)
      if (!record || record.featureKey || !label.trim() || label.trim().length > 1024) return false
      record.label = label.trim()
      this.project(record)
      return true
    } finally {
      this.publish()
    }
  }

  linkSaved(groupId: string, savedGroupId: string | null): boolean {
    try {
      const record = this.records.get(groupId)
      if (!record || (savedGroupId !== null && (!savedGroupId || savedGroupId.length > 1024)))
        return false
      if (savedGroupId === null) delete record.savedGroupId
      else record.savedGroupId = savedGroupId
      return true
    } finally {
      this.publish()
    }
  }

  didActivate(tabId: string): void {
    const record = this.groupForTab(tabId)
    if (!record) return
    try {
      record.recentTabIds = [
        tabId,
        ...record.recentTabIds.filter(id => id !== tabId && record.tabIds.includes(id))
      ].slice(0, 2)
      this.project(record)
    } finally {
      this.publish()
    }
  }

  private representative(record: TabGroupRecord): IdeTab | undefined {
    const active = this.store.groups().find(group => group.id === record.paneId)?.activeTabId
    const id =
      active && record.tabIds.includes(active)
        ? active
        : (record.recentTabIds[0] ?? record.tabIds[0])
    return id ? this.store.getTab(id) : undefined
  }

  renderSections(paneId: string): TabGroupSection[] {
    const pane = this.store.groups().find(group => group.id === paneId)
    if (!pane) return []
    const seen = new Set<string>()
    const sections: TabGroupSection[] = []
    const tabIds = this.store.presentTabIds?.(pane.tabIds) ?? pane.tabIds
    const presented = this.store.presentGroups?.(this.snapshot())
    const groups = presented && new Map(presented.map(group => [group.id, group]))
    for (const id of tabIds) {
      const tab = this.store.getTab(id)
      if (!tab) continue
      const canonicalGroup = this.groupForTab(id)
      const group = groups ? canonicalGroup && groups.get(canonicalGroup.id) : canonicalGroup
      if (!group) {
        sections.push({ id, group: null, tabs: [tab], collapsed: false })
        continue
      }
      if (seen.has(group.id)) continue
      seen.add(group.id)
      const members = group.expanded
        ? tabIds
            .filter(member => this.membership.get(member) === group.id)
            .flatMap(member => this.store.getTab(member) ?? [])
        : [this.representative(group)].filter((member): member is IdeTab => !!member)
      sections.push({ id: group.id, group, tabs: members, collapsed: !group.expanded })
    }
    return sections
  }

  visibleTabs(paneId: string): IdeTab[] {
    return this.renderSections(paneId).flatMap(section => section.tabs)
  }

  /** Prefer a retained view in the current group before another group with the same source. */
  activatePath(
    path: string,
    kind?: IdeTab['kind'],
    options?: { groupedOnly?: boolean }
  ): string | null {
    try {
      const panes = [...this.store.groups()].sort(
        (left, right) =>
          Number(right.id === this.store.focusedPane()) -
          Number(left.id === this.store.focusedPane())
      )
      for (const pane of panes) {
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
          if (!sameDocumentPath(tabGroupMemberPath(tab), path)) continue
          this.store.activate(pane.id, tab.id)
          return tab.id
        }
      }
      return null
    } finally {
      this.publish()
    }
  }

  /** Select an already retained canonical view exactly, preserving its owning group. */
  activateMember(sourceTabId: string, targetTabId: string): boolean {
    try {
      if (!this.owner(sourceTabId) || !this.store.getTab(sourceTabId)) return false
      const owner = this.owner(targetTabId)
      if (!owner || !this.store.getTab(targetTabId)) return false
      this.store.activate(owner.id, targetTabId)
      return true
    } finally {
      this.publish()
    }
  }

  detach(tabId: string): void {
    try {
      this.detachMember(tabId, true)
    } finally {
      this.publish()
    }
  }

  private detachMember(tabId: string, notify: boolean): void {
    try {
      this.invalidate(tabId)
      const record = this.groupForTab(tabId)
      this.membership.delete(tabId)
      this.contexts.delete(tabId)
      const tab = this.store.getTab(tabId)
      if (tab) delete tab.featureSlot
      if (!record) return
      record.tabIds = record.tabIds.filter(id => id !== tabId)
      record.recentTabIds = record.recentTabIds.filter(id => id !== tabId)
      if (record.tabIds.length < 2) {
        this.records.delete(record.id)
        record.recentTabIds = []
        for (const remaining of record.tabIds) {
          this.membership.delete(remaining)
          this.contexts.delete(remaining)
          const retained = this.store.getTab(remaining)
          if (retained) delete retained.featureSlot
        }
      } else {
        if (!record.recentTabIds.length) record.recentTabIds = [record.tabIds[0]!]
        this.project(record)
      }
      if (notify) this.membershipChanged(record)
    } finally {
      this.publish()
    }
  }

  removeTab(tabId: string): void {
    try {
      const record = this.groupForTab(tabId)
      this.detachMember(tabId, !record || !this.closingGroups.has(record.id))
    } finally {
      this.publish()
    }
  }

  didMove(tabId: string, paneId: string): void {
    try {
      const record = this.groupForTab(tabId)
      if (!record) return
      record.paneId = paneId
      const pane = this.store.groups().find(group => group.id === paneId)
      if (pane) record.tabIds = pane.tabIds.filter(id => this.membership.get(id) === record.id)
      this.project(record)
      this.membershipChanged(record)
    } finally {
      this.publish()
    }
  }

  /** A renamed source changes the portable views even when membership is unchanged. */
  didRemapPaths(tabIds: readonly string[]): void {
    try {
      const groups = new Set(tabIds.flatMap(id => this.groupForTab(id) ?? []))
      for (const group of groups) this.membershipChanged(group)
    } finally {
      this.publish()
    }
  }

  /** Center drops merge whole collapsed groups, or the single dragged expanded member. */
  merge(tabId: string, targetTabId: string): boolean {
    try {
      if (tabId === targetTabId || !this.store.getTab(tabId) || !this.store.getTab(targetTabId))
        return false
      const source = this.groupForTab(tabId)
      let target = this.groupForTab(targetTabId)
      if (source && source === target) return false
      const moving = source && !source.expanded ? [...source.tabIds] : [tabId]
      const editingSource = !source || moving.length < source.tabIds.length
      const paneId = target?.paneId ?? this.owner(targetTabId)!.id
      const targetIds = target?.tabIds.slice() ?? [targetTabId]
      for (const id of moving) this.detachMember(id, editingSource)
      const pane = this.store.groups().find(group => group.id === paneId)!
      const insertion = Math.max(...targetIds.map(id => pane.tabIds.indexOf(id))) + 1
      this.store.move(moving, paneId, insertion)
      if (!target) target = this.create(targetTabId, { expanded: true, members: moving })
      if (!target) return false
      if (target.featureKey) {
        target.featureKey = null
        target.label = 'Tab Group'
      }
      for (const id of moving) {
        this.membership.set(id, target.id)
        this.contexts.delete(id)
        if (!target.tabIds.includes(id)) target.tabIds.push(id)
        this.store.pin(id)
      }
      this.store.pin(targetTabId)
      this.didMove(targetTabId, paneId)
      this.store.activate(paneId, tabId)
      return true
    } finally {
      this.publish()
    }
  }

  /** Edge insertion explicitly adopts into an expanded target, retaining canonical IDs. */
  moveInto(tabId: string, targetGroupId: string, canonicalIndex?: number): boolean {
    try {
      const target = this.records.get(targetGroupId)
      if (!target || !this.owner(tabId) || !this.store.getTab(tabId)) return false
      const source = this.groupForTab(tabId)
      const moving = source && !source.expanded ? [...source.tabIds] : [tabId]
      const editingSource = !source || moving.length < source.tabIds.length
      this.invalidate(tabId)
      if (source !== target) {
        for (const id of moving) this.detachMember(id, editingSource)
        if (target.featureKey) {
          target.featureKey = null
          target.label = 'Tab Group'
        }
      }
      this.store.move(moving, target.paneId, canonicalIndex)
      for (const id of moving) {
        this.membership.set(id, target.id)
        this.contexts.delete(id)
        if (!target.tabIds.includes(id)) target.tabIds.push(id)
        this.store.pin(id)
      }
      this.didMove(tabId, target.paneId)
      this.store.activate(target.paneId, tabId)
      return true
    } finally {
      this.publish()
    }
  }

  async switchMember(
    tabId: string,
    open: (isCurrent: () => boolean) => Promise<string | null> | string | null,
    isCurrent: () => boolean = () => true,
    requestedPath?: string,
    options: { activate?: boolean } = {}
  ): Promise<boolean> {
    try {
      const pane = this.owner(tabId)
      const anchor = this.store.getTab(tabId)
      if (!pane || !anchor) return false
      const slotId = this.slotId(tabId)
      const previousActive = pane.activeTabId
      const featureKey = this.groupKey(tabId)
      const token = ++this.request
      this.pending.set(slotId, token)
      for (const id of this.memberTabIds(tabId)) this.store.pin(id)
      const current = () =>
        isCurrent() &&
        this.store.getTab(tabId) === anchor &&
        this.owner(tabId)?.id === pane.id &&
        this.slotId(tabId) === slotId &&
        this.groupKey(tabId) === featureKey &&
        this.pending.get(slotId) === token
      try {
        const openedId = await open(current)
        if (!openedId || !current()) return false
        let member = this.store.getTab(openedId)
        if (!member || member.kind === 'diff' || member.kind === 'agent') return false
        const memberPath = requestedPath ?? tabGroupMemberPath(member)
        const identity = viewIdentity(member)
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
                    viewIdentity(tab) === identity &&
                    sameDocumentPath(tabGroupMemberPath(tab), memberPath)
                )
        if (retained) member = retained
        else if (this.owner(member.id)?.id !== pane.id) this.store.move([member.id], pane.id)
        if (member.id === tabId) {
          if (options.activate !== false) this.store.activate(pane.id, tabId)
          return true
        }
        const context = this.contexts.get(tabId)
        const record =
          this.groupForTab(tabId) ??
          this.create(tabId, {
            id: slotId,
            members: [member.id],
            featureKey,
            label: context?.label
          })!
        this.contexts.delete(member.id)
        this.membership.set(member.id, record.id)
        if (!record.tabIds.includes(member.id)) record.tabIds.push(member.id)
        member.featureSlot = {
          id: record.id,
          groupKey: record.featureKey,
          groupLabel: record.label,
          memberPath,
          selected: true
        }
        this.project(record)
        this.store.pin(member.id)
        if (options.activate !== false) this.store.activate(pane.id, member.id)
        else if (
          previousActive &&
          pane.activeTabId !== previousActive &&
          pane.tabIds.includes(previousActive)
        )
          this.store.activate(pane.id, previousActive)
        this.membershipChanged(record)
        return true
      } finally {
        if (this.pending.get(slotId) === token) this.pending.delete(slotId)
      }
    } finally {
      this.publish()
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
      if (members.length < 2 || members.some(id => !this.owner(id) || !this.store.getTab(id)))
        return null
      const existing = this.groupForTab(members[0]!)
      if (
        existing &&
        members.every(id => this.groupForTab(id) === existing) &&
        existing.tabIds.length === members.length
      ) {
        const pane = this.store.groups().find(group => group.id === existing.paneId)!
        const insertion = Math.min(...members.map(id => pane.tabIds.indexOf(id)))
        this.store.move(members, existing.paneId, insertion)
        existing.tabIds = members
        existing.expanded = input.expanded
        existing.label = input.label
        existing.featureKey = input.featureKey
        existing.recentTabIds = [...new Set(input.recentTabIds ?? [])]
          .filter(id => members.includes(id))
          .slice(0, 2)
        this.project(existing)
        this.store.activate(
          existing.paneId,
          input.activeTabId && members.includes(input.activeTabId) ? input.activeTabId : members[0]!
        )
        return existing
      }
      const paneId = this.owner(members[0]!)!.id
      const partiallyMoved = new Map<string, TabGroupRecord>()
      for (const id of members) {
        const source = this.groupForTab(id)
        if (
          source?.savedGroupId &&
          source.savedGroupId !== input.id &&
          source.tabIds.some(member => !members.includes(member))
        )
          partiallyMoved.set(source.id, source)
      }
      for (const id of members) this.detachMember(id, false)
      for (const id of members) if (this.owner(id)?.id !== paneId) this.store.move([id], paneId)
      const pane = this.store.groups().find(group => group.id === paneId)!
      const insertion = Math.min(...members.map(id => pane.tabIds.indexOf(id)))
      this.store.move(members, paneId, insertion)
      const record = this.create(members[0]!, {
        id: input.id && !this.records.has(input.id) ? input.id : undefined,
        label: input.label,
        featureKey: input.featureKey,
        expanded: input.expanded,
        members: members.slice(1)
      })
      if (!record) {
        for (const source of partiallyMoved.values()) this.membershipChanged(source)
        return null
      }
      record.tabIds = members
      record.recentTabIds = [...new Set(input.recentTabIds ?? [])]
        .filter(id => members.includes(id))
        .slice(0, 2)
      for (const id of members) this.store.pin(id)
      this.project(record)
      this.store.activate(
        paneId,
        input.activeTabId && members.includes(input.activeTabId) ? input.activeTabId : members[0]!
      )
      for (const source of partiallyMoved.values()) this.membershipChanged(source)
      return record
    } finally {
      this.publish()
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
    try {
      this.membershipGeneration++
      this.closingGroups.clear()
      this.pending.clear()
      this.membership.clear()
      this.contexts.clear()
      this.records.clear()
    } finally {
      this.publish()
    }
  }

  /** Restore explicit groups, migrating older per-tab feature membership when needed. */
  normalize(serialized?: readonly SerializedTabGroup[]): void {
    try {
      this.clear()
      const occupied = new Set<string>()
      const restored = serialized ?? this.legacyGroups()
      for (const input of restored) {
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
        const pane = this.store.groups().find(group => group.id === input.paneId)
        if (!pane || this.records.has(input.id)) continue
        const tabIds = [...new Set(input.tabIds)].filter(
          id =>
            typeof id === 'string' &&
            pane.tabIds.includes(id) &&
            this.store.getTab(id) &&
            !occupied.has(id)
        )
        if (tabIds.length < 2) continue
        const active =
          pane.activeTabId && tabIds.includes(pane.activeTabId) ? pane.activeTabId : null
        const recent = [...new Set([active, ...input.recentTabIds, ...tabIds])]
          .filter((id): id is string => typeof id === 'string' && tabIds.includes(id))
          .slice(0, 2)
        const record = { ...input, tabIds, recentTabIds: recent }
        this.records.set(record.id, record)
        for (const id of tabIds) {
          occupied.add(id)
          this.membership.set(id, record.id)
        }
        this.project(record)
      }
      for (const pane of this.store.groups())
        for (const id of pane.tabIds) {
          if (!occupied.has(id)) {
            const tab = this.store.getTab(id)
            if (tab) delete tab.featureSlot
          }
        }
    } finally {
      this.publish()
    }
  }

  private legacyGroups(): SerializedTabGroup[] {
    const records = new Map<string, SerializedTabGroup>()
    for (const pane of this.store.groups())
      for (const id of pane.tabIds) {
        const tab = this.store.getTab(id)
        const slot = tab?.featureSlot
        if (!slot) continue
        const prior = records.get(slot.id)
        if (prior && prior.paneId !== pane.id) continue
        const record = prior ?? {
          id: slot.id,
          paneId: pane.id,
          label: slot.groupLabel || 'Tab Group',
          featureKey: slot.groupKey,
          tabIds: [],
          expanded: false,
          recentTabIds: []
        }
        record.tabIds.push(id)
        if (slot.selected) record.recentTabIds.unshift(id)
        records.set(record.id, record)
      }
    return [...records.values()]
  }
}

export function recoveryFeatureSlot(value: unknown): IdeTabFeatureSlot | undefined {
  if (!value || typeof value !== 'object') return undefined
  const stored = value as Partial<IdeTabFeatureSlot>
  return typeof stored.id === 'string' &&
    stored.id.length > 0 &&
    stored.id.length <= 1024 &&
    (stored.groupKey === null ||
      (typeof stored.groupKey === 'string' && stored.groupKey.length <= 4096)) &&
    (stored.groupLabel === undefined ||
      (typeof stored.groupLabel === 'string' && stored.groupLabel.length <= 1024)) &&
    (stored.memberPath === undefined || isRecoveryPath(stored.memberPath)) &&
    typeof stored.selected === 'boolean'
    ? {
        id: stored.id,
        groupKey: stored.groupKey,
        ...(stored.groupLabel ? { groupLabel: stored.groupLabel } : {}),
        ...(stored.memberPath ? { memberPath: stored.memberPath } : {}),
        selected: stored.selected
      }
    : undefined
}
export const TabGroupsKey = createContext<Accessor<TabGroups> | null>(null)

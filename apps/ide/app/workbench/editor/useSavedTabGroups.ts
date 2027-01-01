import {
  createContext,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  untrack
} from '@solidjs/signals'

import type { useIdeWorkspace } from './useIdeWorkspace'
import {
  createSavedTabGroupStore,
  type SavedTabGroup,
  type SavedTabGroupIo
} from './savedTabGroups'
import { tabGroupMemberPath, type TabGroupMembershipChange, type TabGroupRecord } from './tabGroups'
import { sameDocumentPath } from './documentIdentity'
import { preferredSavedGroupsForFile, savedTabGroupForFile } from './savedTabGroupFileOpen'
import type { PreparedSavedTabView, SavedTabView } from './savedTabViews'
import { assertPhase, createGenerationGate, type GenerationGate } from '@salplabs/task-queue'

/** Private saved-groups phase. scope()/runScoped hide generation; sync commands own begin/finish. */

type SavedTabGroupsPhase = 'idle' | 'loading' | 'ready' | 'reloading' | 'syncing' | 'disposed'
type SavedTabGroupsMachine = {
  phase: SavedTabGroupsPhase
  gate: GenerationGate
  reloading: number
  opening: number
}

function initialSavedTabGroups(): SavedTabGroupsMachine {
  return { phase: 'idle', gate: createGenerationGate(), reloading: 0, opening: 0 }
}

function beginSavedGroupsConfigure(state: SavedTabGroupsMachine): {
  state: SavedTabGroupsMachine
  token: number
} {
  assertPhase(
    state.phase,
    ['idle', 'loading', 'ready', 'reloading', 'syncing', 'disposed'] as const,
    'configure'
  )
  const token = state.gate.bump()
  return {
    state: {
      phase: 'loading',
      gate: state.gate,
      reloading: 0,
      opening: state.opening + 1
    },
    token
  }
}

function beginSavedGroupsReload(state: SavedTabGroupsMachine): {
  state: SavedTabGroupsMachine
  token: number
  request: number
} {
  assertPhase(state.phase, ['idle', 'loading', 'ready', 'reloading', 'syncing'] as const, 'reload')
  const request = state.reloading + 1
  return {
    state: { ...state, phase: 'reloading', reloading: request },
    token: state.gate.generation,
    request
  }
}

function finishSavedGroupsReload(
  state: SavedTabGroupsMachine,
  token: number,
  request: number
): SavedTabGroupsMachine {
  if (!state.gate.isCurrent(token) || request !== state.reloading) return state
  assertPhase(state.phase, ['reloading', 'loading', 'syncing'] as const, 'finish-reload')
  return { ...state, phase: 'ready' }
}

function beginSavedGroupsSync(state: SavedTabGroupsMachine): SavedTabGroupsMachine {
  if (state.phase === 'disposed') return state
  return { ...state, phase: 'syncing' }
}

function finishSavedGroupsSync(state: SavedTabGroupsMachine): SavedTabGroupsMachine {
  if (state.phase !== 'syncing') return state
  return { ...state, phase: 'ready' }
}

function disposeSavedTabGroups(state: SavedTabGroupsMachine): SavedTabGroupsMachine {
  state.gate.dispose()
  return { ...state, phase: 'disposed' }
}

type SavedTabGroupsOptions = {
  owner(): object | null
  currentOwner?(): object | null
  subscribeOwnerChange?(listener: () => void): () => void
  currentSyncMode?(): 'live' | 'manual'
  projectKey(): string | null
  documents: ReturnType<typeof useIdeWorkspace>
  io(): SavedTabGroupIo | null
  syncMode?(): 'live' | 'manual'
  prepareView(
    view: SavedTabView,
    isCurrent: () => boolean,
    usedTabIds?: ReadonlySet<string>,
    savedGroupId?: string
  ): Promise<PreparedSavedTabView | null>
}

/** Per-project saved groups are metadata bookmarks, separate from automatic working-copy recovery. */
export function useSavedTabGroups(options: SavedTabGroupsOptions) {
  let store: ReturnType<typeof createSavedTabGroupStore> | null = null
  const [list, setList] = createSignal<SavedTabGroup[]>([])
  const [loading, setLoading] = createSignal(false)
  const [error, writeError] = createSignal<string | null>(null)
  let machine: SavedTabGroupsMachine = initialSavedTabGroups()
  let disposed = false
  const syncing = new Set<Promise<void>>()
  const syncMode = createMemo(() => options.syncMode?.() ?? 'live')
  const currentOwner = options.currentOwner ?? (() => untrack(options.owner))
  const currentMode =
    options.currentSyncMode ?? (() => untrack(() => options.syncMode?.() ?? 'live'))
  type Layout = Pick<
    SavedTabGroup,
    'label' | 'featureKey' | 'expanded' | 'members' | 'activeMember' | 'recentMembers'
  >
  type PendingSync = {
    change: TabGroupMembershipChange
    current(): boolean
    ready: Promise<void>
    layout?: Layout
    writing?: Promise<boolean>
  }
  type SavedScope = {
    key: string
    store: ReturnType<typeof createSavedTabGroupStore>
    current(): boolean
  }
  let pendingChanges = new Map<string, PendingSync>()
  const [pendingLayouts, setPendingLayouts] = createSignal(new Map<string, PendingSync>())
  function publishPending(next: Map<string, PendingSync>) {
    pendingChanges = next
    setPendingLayouts(next)
  }
  let savedGroups: SavedTabGroup[] = []
  const [syncingIds, setSyncingIds] = createSignal(new Set<string>())
  const writingCounts = new Map<string, number>()
  const observedOpen = new Map<string, { record: TabGroupRecord; signature: string }>()
  const membershipSignature = (group: TabGroupRecord) =>
    JSON.stringify([group.savedGroupId, group.tabIds])
  function hasPending(id: string): boolean {
    return !!pendingLayouts().get(id)?.current()
  }
  const hasPendingChange = (id: string) => !!pendingChanges.get(id)?.current()
  const isWriting = (id: string) => (writingCounts.get(id) ?? 0) > 0
  function isSyncing(id: string): boolean {
    return syncingIds().has(id)
  }
  function forgetPending(id: string, entry?: PendingSync) {
    if (entry && pendingChanges.get(id) !== entry) return
    const next = new Map(pendingChanges)
    next.delete(id)
    publishPending(next)
  }
  function track<T>(task: Promise<T>): Promise<T> {
    const settled = task.then(
      () => {},
      () => {}
    )
    syncing.add(settled)
    void settled.finally(() => syncing.delete(settled))
    return task
  }
  function fail(cause: unknown) {
    writeError(() => (cause instanceof Error ? cause.message : String(cause)))
  }
  /** Project/store admission without exposing generation tokens. */
  function scope(): SavedScope | null {
    const owner = currentOwner()
    const key = options.projectKey()
    const token = machine.gate.generation
    const controller = options.documents.controller
    const selected = store
    return owner && key && selected
      ? {
          key,
          store: selected,
          current: () =>
            !disposed &&
            machine.gate.isCurrent(token) &&
            currentOwner() === owner &&
            options.projectKey() === key &&
            options.documents.controller === controller &&
            store === selected
        }
      : null
  }
  async function runScoped<T>(work: (scope: SavedScope) => Promise<T>): Promise<T | null> {
    const admitted = scope()
    if (!admitted) return null
    return work(admitted)
  }
  async function reload(): Promise<void> {
    const owner = currentOwner()
    const selected = store
    const started = beginSavedGroupsReload(machine)
    machine = started.state
    const token = started.token
    const request = started.request
    try {
      const values = selected ? await selected.list() : []
      if (
        !disposed &&
        machine.gate.isCurrent(token) &&
        request === machine.reloading &&
        currentOwner() === owner &&
        store === selected
      ) {
        machine = finishSavedGroupsReload(machine, token, request)
        savedGroups = values
        setList(values)
        const savedIds = new Set(values.map(group => group.id))
        for (const [id, entry] of pendingChanges) {
          if (
            !savedIds.has(id) ||
            (entry.layout &&
              !isWriting(id) &&
              sameMembership(
                values.find(group => group.id === id),
                entry.layout
              ))
          )
            forgetPending(id, entry)
        }
        if (selected && owner && options.projectKey())
          for (const group of options.documents.tabGroups.list()) {
            if (group.savedGroupId && !savedIds.has(group.savedGroupId))
              options.documents.tabGroups.linkSaved(group.id, null)
          }
        writeError(() => null)
      }
    } catch (cause) {
      if (
        !disposed &&
        machine.gate.isCurrent(token) &&
        request === machine.reloading &&
        store === selected
      ) {
        savedGroups = []
        setList([])
        fail(cause)
      }
    }
  }
  let boundOwner: object | null | undefined, boundKey: string | null | undefined
  function configureOwner() {
    const owner = currentOwner(),
      key = untrack(options.projectKey)
    if (owner === boundOwner && key === boundKey) return
    boundOwner = owner
    boundKey = key
    const configured = beginSavedGroupsConfigure(machine)
    machine = configured.state
    publishPending(new Map())
    setSyncingIds(new Set<string>())
    observedOpen.clear()
    writingCounts.clear()
    syncing.clear()
    setLoading(false)
    savedGroups = []
    setList([])
    const io = untrack(options.io)
    store = io ? createSavedTabGroupStore(io) : null
    void reload()
  }
  runWithOwner(null, configureOwner)
  const stopOwner = options.subscribeOwnerChange?.(configureOwner)
  const stop = createRoot(dispose => {
    createEffect(
      () => [options.owner(), options.projectKey()] as const,
      () => configureOwner(),
      { defer: true }
    )
    return dispose
  })
  function sameMembership(saved: SavedTabGroup | undefined, layout: Layout): boolean {
    return (
      !!saved &&
      saved.featureKey === layout.featureKey &&
      JSON.stringify(saved.members) === JSON.stringify(layout.members)
    )
  }
  async function prepare(entry: PendingSync): Promise<void> {
    const { group, tabs } = entry.change
    try {
      const members: SavedTabView[] = []
      for (const tab of tabs) {
        if (!entry.current()) return
        const descriptor = await options.documents.tabHost.serializeTabMetadata(tab)
        if (!entry.current()) return
        members.push({ memberPath: tabGroupMemberPath(tab), descriptor })
      }
      if (!entry.current() || !members.length) return
      const active =
        entry.change.activeTabId && group.tabIds.includes(entry.change.activeTabId)
          ? entry.change.activeTabId
          : (group.recentTabIds.find(tabId => group.tabIds.includes(tabId)) ?? group.tabIds[0]!)
      entry.layout = {
        label: group.label,
        featureKey: group.featureKey,
        expanded: group.expanded,
        members,
        activeMember: group.tabIds.indexOf(active),
        recentMembers: group.recentTabIds
          .map(tabId => group.tabIds.indexOf(tabId))
          .filter(index => index >= 0)
      }
      if (
        !isWriting(group.savedGroupId!) &&
        sameMembership(
          savedGroups.find(saved => saved.id === group.savedGroupId),
          entry.layout
        )
      ) {
        forgetPending(group.savedGroupId!, entry)
        writeError(() => null)
      }
    } catch (cause) {
      if (entry.current()) fail(cause)
    }
  }
  function queueChange(change: TabGroupMembershipChange): PendingSync | null {
    const admitted = scope()
    const id = change.group.savedGroupId
    if (!admitted || !id) return null
    const live = options.documents.tabGroups.get(change.group.id)
    if (live) observedOpen.set(live.id, { record: live, signature: membershipSignature(live) })
    const entry: PendingSync = {
      change,
      current: () => admitted.current() && change.isCurrent() && pendingChanges.get(id) === entry,
      ready: Promise.resolve()
    }
    publishPending(new Map(pendingChanges).set(id, entry))
    entry.ready = prepare(entry)
    track(
      entry.ready.then(async () => {
        if (entry.current() && currentMode() === 'live') await syncSaved(id, true)
      })
    )
    return entry
  }
  /** Explicitly publish a pending layout, even after its open group dissolves or closes. */
  async function syncSaved(id: string, automatic = false): Promise<boolean> {
    return (
      (await runScoped(async admitted => {
        let entry = pendingChanges.get(id)
        while (entry?.current()) {
          await entry.ready
          if (!admitted.current()) return false
          const latest = pendingChanges.get(id)
          if (latest !== entry) {
            entry = latest
            continue
          }
          if (!entry.current() || (automatic && currentMode() !== 'live')) return false
          if (!entry.layout) {
            entry.ready = prepare(entry)
            await entry.ready
            if (!entry.current() || !entry.layout) return false
          }
          if (entry.writing) {
            const changed = await entry.writing
            return !automatic && !changed && entry.current() ? syncSaved(id) : changed
          }
          const selected = entry
          const current = () => selected.current() && (!automatic || currentMode() === 'live')
          writingCounts.set(id, (writingCounts.get(id) ?? 0) + 1)
          setSyncingIds(new Set(writingCounts.keys()))
          if (machine.phase !== 'syncing') machine = beginSavedGroupsSync(machine)
          const writing = (async () => {
            try {
              const changed = await admitted.store.sync(id, selected.layout!, current)
              if (!admitted.current()) return false
              if (changed) forgetPending(id, selected)
              await reload()
              return admitted.current() && changed
            } catch (cause) {
              if (admitted.current() && selected.current()) fail(cause)
              return false
            } finally {
              if (admitted.current()) {
                const remaining = (writingCounts.get(id) ?? 1) - 1
                if (remaining) writingCounts.set(id, remaining)
                else {
                  writingCounts.delete(id)
                  const next = new Set(writingCounts.keys())
                  next.delete(id)
                  setSyncingIds(() => next)
                }
                if (!writingCounts.size) machine = finishSavedGroupsSync(machine)
              }
              selected.writing = undefined
            }
          })()
          selected.writing = writing
          const changed = await track(writing)
          return !automatic &&
            admitted.current() &&
            pendingChanges.get(id) !== selected &&
            hasPendingChange(id)
            ? syncSaved(id)
            : changed
        }
        return admitted.current() && savedGroups.some(saved => saved.id === id)
      })) ?? false
    )
  }
  const snapshotOpenGroup = (groupId: string) =>
    options.documents.tabGroups.captureMembership(groupId)
  async function syncOpenGroup(groupId: string): Promise<boolean> {
    const change = snapshotOpenGroup(groupId)
    if (!change?.group.savedGroupId) return false
    queueChange(change)
    return syncSaved(change.group.savedGroupId)
  }
  const stopMembership = options.documents.tabGroups.onMembershipChange(queueChange)
  // Manual layouts recovered after restart are compared with the saved collection too.
  // Opening a saved snapshot itself must not replace an unsynced manual layout.
  const stopRecovered = createRoot(dispose => {
    createEffect(
      () => ({
        manual: syncMode() === 'manual',
        loading: loading(),
        saved: list(),
        groups: options.documents.tabGroups.read().groups
      }),
      publication => {
        if (!publication.manual || publication.loading) return
        untrack(() => {
          for (const snapshot of publication.groups) {
            const group = options.documents.tabGroups.get(snapshot.id)
            if (!group) continue
            const observed = observedOpen.get(group.id),
              signature = membershipSignature(group)
            if (observed?.record === group && observed.signature === signature) continue
            observedOpen.set(group.id, { record: group, signature })
            if (!group.savedGroupId || hasPendingChange(group.savedGroupId)) continue
            const change = snapshotOpenGroup(group.id)
            if (change) queueChange(change)
          }
        })
      },
      { defer: true }
    )
    return dispose
  })
  const stopMode = createRoot(dispose => {
    createEffect(
      syncMode,
      (mode, prior) => {
        if (mode !== 'live' || prior !== 'manual') return
        untrack(() => {
          for (const group of options.documents.tabGroups.list()) {
            if (!group.savedGroupId || hasPendingChange(group.savedGroupId)) continue
            const change = snapshotOpenGroup(group.id)
            if (change) queueChange(change)
          }
          for (const id of pendingChanges.keys()) track(syncSaved(id, true))
        })
      },
      { defer: true }
    )
    return dispose
  })
  /** Wait for in-flight serialization/writes; manual layouts remain unpublished. */
  async function flushSync(): Promise<void> {
    if (currentMode() === 'live') for (const id of pendingChanges.keys()) track(syncSaved(id, true))
    while (syncing.size) await Promise.all([...syncing])
  }
  async function save(groupId: string, name?: string): Promise<string | null> {
    return runScoped(async admitted => {
      const record = options.documents.tabGroups.get(groupId)
      if (!record || record.tabIds.length < 2) return null
      const tabIds = [...record.tabIds]
      const savedId = record.savedGroupId ?? groupId
      const current = () =>
        admitted.current() &&
        options.documents.tabGroups.get(groupId) === record &&
        record.tabIds.length === tabIds.length &&
        record.tabIds.every((id, index) => id === tabIds[index])
      try {
        const members: SavedTabView[] = []
        for (const id of tabIds) {
          const tab = options.documents.groupStore.getTab(id)
          if (!tab || !current()) return null
          const descriptor = await options.documents.tabHost.serializeTabMetadata(tab)
          if (!current()) return null
          members.push({ memberPath: tabGroupMemberPath(tab), descriptor })
        }
        if (!current()) return null
        const now = Date.now()
        const existing = (await admitted.store.list()).find(group => group.id === savedId)
        if (!current()) return null
        const pane = options.documents.groupStore
          .listGroups()
          .find(group => group.id === record.paneId)
        const active =
          pane?.activeTabId && tabIds.includes(pane.activeTabId)
            ? pane.activeTabId
            : (record.recentTabIds[0] ?? tabIds[0]!)
        const label = name?.trim() || existing?.name || record.label
        const value: SavedTabGroup = {
          id: savedId,
          name: label,
          label: record.featureKey ? record.label : label,
          featureKey: record.featureKey,
          expanded: record.expanded,
          members,
          activeMember: tabIds.indexOf(active),
          recentMembers: record.recentTabIds
            .map(id => tabIds.indexOf(id))
            .filter(index => index >= 0),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now
        }
        await admitted.store.save(value)
        if (!current()) return null
        options.documents.tabGroups.linkSaved(groupId, savedId)
        forgetPending(savedId)
        await reload()
        return current() ? savedId : null
      } catch (cause) {
        if (admitted.current()) fail(cause)
        return null
      }
    })
  }
  async function rename(id: string, name: string): Promise<boolean> {
    return (
      (await runScoped(async admitted => {
        try {
          const changed = await admitted.store.rename(id, name)
          if (!admitted.current()) return false
          await reload()
          return admitted.current() && changed
        } catch (cause) {
          if (admitted.current()) fail(cause)
          return false
        }
      })) ?? false
    )
  }
  /** A tab-bar rename commits its bookmark first, leaving the live label untouched on failure. */
  async function renameOpenGroup(groupId: string, name: string): Promise<boolean> {
    const groups = options.documents.tabGroups
    const record = groups.get(groupId)
    const label = name.trim()
    if (!record || record.featureKey || !label || label.length > 1024) return false
    const admitted = scope()
    if (!admitted) return !record.savedGroupId && groups.rename(groupId, label)
    const current = () =>
      admitted.current() && groups.get(groupId) === record && record.featureKey === null
    try {
      const saved = (await admitted.store.list()).find(
        group => group.id === (record.savedGroupId ?? groupId)
      )
      if (!current()) return false
      if (saved) {
        if (!(await admitted.store.rename(saved.id, label)))
          throw new Error('The saved tab group is no longer available. Reload and try again.')
        if (!current()) return false
        groups.linkSaved(groupId, saved.id)
      } else if (record.savedGroupId) groups.linkSaved(groupId, null)
      if (!groups.rename(groupId, label)) return false
      await reload()
      return current()
    } catch (cause) {
      if (admitted.current()) fail(cause)
      return false
    }
  }
  async function remove(id: string): Promise<boolean> {
    return (
      (await runScoped(async admitted => {
        try {
          const changed = await admitted.store.remove(id)
          if (!admitted.current()) return false
          if (changed) forgetPending(id)
          if (changed)
            for (const group of options.documents.tabGroups.list()) {
              if (group.savedGroupId === id) options.documents.tabGroups.linkSaved(group.id, null)
            }
          await reload()
          return admitted.current() && changed
        } catch (cause) {
          if (admitted.current()) fail(cause)
          return false
        }
      })) ?? false
    )
  }
  type OpenOptions = { path?: string; isCurrent?: () => boolean }
  async function restore(
    id: string,
    requestOptions: OpenOptions,
    request: number
  ): Promise<string | null> {
    const admitted = scope()
    if (!admitted) return null
    const current = () =>
      admitted.current() && request === machine.opening && (requestOptions.isCurrent?.() ?? true)
    setLoading(() => true)
    writeError(() => null)
    const prepared: PreparedSavedTabView[] = []
    try {
      await flushSync()
      if (!current()) return null
      const saved = (await admitted.store.list()).find(group => group.id === id)
      if (!current()) return null
      if (
        !saved ||
        (requestOptions.path &&
          !saved.members.some(member => sameDocumentPath(member.memberPath, requestOptions.path!)))
      )
        return null
      const existing = options.documents.tabGroups.list().find(group => group.savedGroupId === id)
      if (currentMode() === 'manual' && hasPendingChange(id) && existing) {
        const active = requestOptions.path
          ? existing.tabIds.find(id =>
              sameDocumentPath(options.documents.tabGroups.memberPath(id), requestOptions.path!)
            )
          : (existing.recentTabIds.find(tabId => existing.tabIds.includes(tabId)) ??
            existing.tabIds[0]!)
        if (!active) return null
        options.documents.setActiveTab(existing.paneId, active)
        return existing.id
      }
      const ids: string[] = []
      for (const member of saved.members) {
        if (!current()) return null
        const view = await options.prepareView(
          member,
          current,
          new Set(ids),
          saved.members.length > 1 ? saved.id : undefined
        )
        if (view) prepared.push(view)
        if (!current()) return null
        if (!view)
          throw new Error(`Could not open ${member.memberPath}. The saved group was preserved.`)
        ids.push(view.id)
      }
      if (!current()) return null
      if (
        ids.some(tabId => {
          const group = options.documents.tabGroups.groupForTab(tabId)
          return group && (group.savedGroupId ?? group.id) !== saved.id
        })
      )
        throw new Error('A saved view joined another tab group while reopening. Try again.')
      if (new Set(ids).size !== ids.length || prepared.some(view => !view.current()))
        throw new Error('A saved view changed while reopening. Try again.')
      // All asynchronous work is complete. Native rendered consumers observe the
      // final membership once; no standalone member is published between awaits.
      for (const view of prepared) {
        if (!current() || view.commit({ activate: false }) !== view.id)
          throw new Error('A saved view is no longer available.')
      }
      if (ids.length === 1) {
        const pane = options.documents.groupStore
          .listGroups()
          .find(group => group.tabIds.includes(ids[0]!))
        if (!pane) throw new Error('The saved view is no longer available.')
        options.documents.setActiveTab(pane.id, ids[0]!)
        return ids[0]!
      }
      const requestedMember = requestOptions.path
        ? saved.members.findIndex(member =>
            sameDocumentPath(member.memberPath, requestOptions.path!)
          )
        : -1
      const record = options.documents.tabGroups.assemble(ids, {
        id: saved.id,
        label: saved.label,
        featureKey: saved.featureKey,
        expanded: saved.expanded,
        activeTabId: ids[requestedMember >= 0 ? requestedMember : saved.activeMember],
        recentTabIds: saved.recentMembers.flatMap(index => ids[index] ?? [])
      })
      if (!record) throw new Error('The saved group no longer has two distinct available views.')
      options.documents.tabGroups.linkSaved(record.id, saved.id)
      return record.id
    } catch (cause) {
      if (current()) fail(cause)
      return null
    } finally {
      for (const view of prepared) view.dispose()
      if (request === machine.opening) setLoading(() => false)
    }
  }
  function open(id: string, requestOptions: OpenOptions = {}): Promise<string | null> {
    machine = { ...machine, opening: machine.opening + 1 }
    return restore(id, requestOptions, machine.opening)
  }
  async function openForFile(
    path: string,
    isCurrent: () => boolean = () => true
  ): Promise<string | null> {
    const admitted = scope()
    if (!admitted || !isCurrent()) return null
    machine = { ...machine, opening: machine.opening + 1 }
    const request = machine.opening
    const current = () => admitted.current() && request === machine.opening && isCurrent()
    setLoading(() => true)
    writeError(() => null)
    try {
      // Hardly any file is in a saved group. Such a file opens with the click, not after a read.
      const isKnown = machine.phase === 'ready' && !syncing.size
      if (isKnown && !savedTabGroupForFile(savedGroups, path)) {
        // Others can change the groups too, for example Git. The next click knows about it.
        void reload()
        return null
      }
      await flushSync()
      if (!current()) return null
      const candidates = await admitted.store.list()
      if (!current()) return null
      const saved = savedTabGroupForFile(
        candidates,
        path,
        preferredSavedGroupsForFile(options.documents, path)
      )
      if (!saved) return null
      const opened = await restore(saved.id, { path, isCurrent: current }, request)
      if (!opened || !current()) return null
      const active = options.documents.groupStore.getActiveTab()
      return active && sameDocumentPath(tabGroupMemberPath(active), path) ? active.id : null
    } catch (cause) {
      if (current()) fail(cause)
      return null
    } finally {
      if (request === machine.opening) setLoading(() => false)
    }
  }
  function dispose() {
    disposed = true
    machine = { ...disposeSavedTabGroups(machine), opening: machine.opening + 1 }
    setLoading(() => false)
    stopOwner?.()
    stop()
    stopMembership()
    stopRecovered()
    stopMode()
    publishPending(new Map())
    setSyncingIds(new Set<string>())
  }
  if (getOwner()) onCleanup(dispose)
  return {
    currentGroups: () => savedGroups,
    list,
    loading,
    error,
    syncMode,
    hasPending,
    isSyncing,
    syncSaved,
    syncOpenGroup,
    save,
    rename,
    renameOpenGroup,
    remove,
    open,
    openForFile,
    reload,
    flushSync,
    dispose
  }
}
export type SavedTabGroups = ReturnType<typeof useSavedTabGroups>
export const SavedTabGroupsKey = createContext<SavedTabGroups | null>(null, 'SavedTabGroups')

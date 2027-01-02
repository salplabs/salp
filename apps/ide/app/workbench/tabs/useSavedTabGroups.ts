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

import type { EditorDocuments } from '~/workbench/editor/useWorkspace'
import {
  createSavedTabGroupStore,
  layoutOf,
  sameMembership,
  type SavedLayout,
  type SavedTabGroup,
  type SavedTabGroupIo
} from './savedTabGroups'
import type { TabGroupMembershipChange } from './tabGroups'
import type { EditorTab } from './editorTabs'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  preferredSavedGroupsForFile,
  savedTabGroupForFile
} from '~/workbench/editor/savedTabGroupFileOpen'
import type { SavedTabView } from './savedTabViews'
import { restoreSavedTabGroup, type SavedGroupHost } from './restoreSavedTabGroup'
import { Cell } from '~/shared/cell'

type SavedTabGroupsOptions = {
  owner(): object | null
  ownerNow?(): object | null
  subscribeOwnerChange?(listener: () => void): () => void
  syncModeNow?(): 'live' | 'manual'
  projectKey(): string | null
  documents: EditorDocuments
  io(): SavedTabGroupIo | null
  syncMode?(): 'live' | 'manual'
  prepareView: SavedGroupHost['prepareView']
}

/** Per-project saved groups are metadata bookmarks, separate from automatic working-copy recovery. */
export function useSavedTabGroups(options: SavedTabGroupsOptions) {
  const savedView = (tab: EditorTab): SavedTabView => ({
    memberPath: options.documents.editors.tabs.tabGroupMemberPath(tab),
    descriptor: options.documents.editors.tabs.portableTab(tab)
  })

  let store: ReturnType<typeof createSavedTabGroupStore> | null = null
  const savedGroups = new Cell<SavedTabGroup[]>([])
  const [loading, setLoading] = createSignal(false)
  const [error, writeError] = createSignal<string | null>(null)
  let opening = 0
  let reloading = 0
  let loaded = false
  let disposed = false
  const syncing = new Set<Promise<void>>()
  const syncMode = createMemo(() => options.syncMode?.() ?? 'live')
  const ownerNow = options.ownerNow ?? (() => untrack(options.owner))
  const syncModeNow = options.syncModeNow ?? (() => untrack(() => options.syncMode?.() ?? 'live'))
  type PendingSync = {
    change: TabGroupMembershipChange
    current(): boolean
    /** Missing if a tab cannot be saved. */
    layout?: SavedLayout
    writing?: Promise<boolean>
  }
  type SavedScope = {
    store: ReturnType<typeof createSavedTabGroupStore>
    current(): boolean
  }
  const pending = new Cell(new Map<string, PendingSync>())
  const writingCounts = new Cell(new Map<string, number>())
  function hasPending(id: string): boolean {
    return !!pending.value.get(id)?.current()
  }
  const hasPendingChange = (id: string) => !!pending.now.get(id)?.current()
  function countWrite(id: string, delta: 1 | -1) {
    const next = new Map(writingCounts.now)
    const count = (next.get(id) ?? 0) + delta
    if (count) next.set(id, count)
    else next.delete(id)
    writingCounts.set(next)
  }
  function isSyncing(id: string): boolean {
    return writingCounts.value.has(id)
  }
  function forgetPending(id: string, entry?: PendingSync) {
    if (entry && pending.now.get(id) !== entry) return
    const next = new Map(pending.now)
    next.delete(id)
    pending.set(next)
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
  function scope(): SavedScope | null {
    const owner = ownerNow()
    const key = options.projectKey()
    const controller = options.documents.controller
    const selected = store
    return !disposed && owner && key && selected
      ? {
          store: selected,
          current: () =>
            !disposed &&
            ownerNow() === owner &&
            options.projectKey() === key &&
            options.documents.controller === controller &&
            store === selected
        }
      : null
  }
  async function reload(): Promise<void> {
    const owner = ownerNow()
    const selected = store
    const request = ++reloading
    const current = () =>
      !disposed && request === reloading && ownerNow() === owner && store === selected
    loaded = false
    try {
      const values = selected ? await selected.list() : []
      if (!current()) return
      loaded = true
      savedGroups.set(values)
      const byId = new Map(values.map(group => [group.id, group]))
      for (const [id, entry] of pending.now) {
        if (
          !byId.has(id) ||
          (entry.layout && !writingCounts.now.has(id) && sameMembership(byId.get(id), entry.layout))
        )
          forgetPending(id, entry)
      }
      if (selected && owner && options.projectKey())
        for (const group of options.documents.tabGroups.list()) {
          if (group.savedGroupId && !byId.has(group.savedGroupId))
            options.documents.tabGroups.linkSaved(group.id, null)
        }
      writeError(null)
    } catch (cause) {
      if (!current()) return
      savedGroups.set([])
      fail(cause)
    }
  }
  let boundOwner: object | null | undefined, boundKey: string | null | undefined
  function configureOwner() {
    const owner = ownerNow(),
      key = untrack(options.projectKey)
    if (disposed || (owner === boundOwner && key === boundKey)) return
    boundOwner = owner
    boundKey = key
    opening++
    pending.set(new Map())
    writingCounts.set(new Map())
    syncing.clear()
    setLoading(false)
    savedGroups.set([])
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
  function prepare(entry: PendingSync): void {
    const { group, tabs } = entry.change
    try {
      if (!tabs.length) return
      entry.layout = layoutOf(group, entry.change.activeTabId, tabs.map(savedView))
      if (
        !writingCounts.now.has(group.savedGroupId!) &&
        sameMembership(
          savedGroups.now.find(saved => saved.id === group.savedGroupId),
          entry.layout
        )
      ) {
        forgetPending(group.savedGroupId!, entry)
        writeError(() => null)
      }
    } catch (cause) {
      fail(cause)
    }
  }
  function queueChange(change: TabGroupMembershipChange): void {
    const admitted = scope()
    const id = change.group.savedGroupId
    if (!admitted || !id) return
    const entry: PendingSync = {
      change,
      current: () => admitted.current() && change.isCurrent() && pending.now.get(id) === entry
    }
    pending.set(new Map(pending.now).set(id, entry))
    if (entry.current()) prepare(entry)
    // Several changes can follow each other. Only the last one is written.
    track(
      Promise.resolve().then(async () => {
        if (entry.current() && syncModeNow() === 'live') await syncSaved(id, true)
      })
    )
  }
  /** Explicitly publish a pending layout, even after its open group dissolves or closes. */
  async function syncSaved(id: string, automatic = false): Promise<boolean> {
    const admitted = scope()
    if (!admitted) return false
    const entry = pending.now.get(id)
    if (!entry?.current()) return savedGroups.now.some(saved => saved.id === id)
    if (automatic && syncModeNow() !== 'live') return false
    if (!entry.layout) prepare(entry)
    if (!entry.layout) return false
    if (entry.writing) {
      const changed = await entry.writing
      return !automatic && !changed && entry.current() ? syncSaved(id) : changed
    }
    const current = () => entry.current() && (!automatic || syncModeNow() === 'live')
    countWrite(id, 1)
    const writing = (async () => {
      try {
        const changed = await admitted.store.sync(id, entry.layout!, current)
        if (!admitted.current()) return false
        if (changed) forgetPending(id, entry)
        await reload()
        return admitted.current() && changed
      } catch (cause) {
        if (admitted.current() && entry.current()) fail(cause)
        return false
      } finally {
        if (admitted.current()) countWrite(id, -1)
        entry.writing = undefined
      }
    })()
    entry.writing = writing
    const changed = await track(writing)
    return !automatic && admitted.current() && pending.now.get(id) !== entry && hasPendingChange(id)
      ? syncSaved(id)
      : changed
  }
  async function syncOpenGroup(groupId: string): Promise<boolean> {
    const change = options.documents.tabGroups.captureMembership(groupId)
    if (!change?.group.savedGroupId) return false
    queueChange(change)
    return syncSaved(change.group.savedGroupId)
  }
  const stopMembership = options.documents.tabGroups.onMembershipChange((change, restored) => {
    if (!restored || syncModeNow() === 'manual') queueChange(change)
  })
  const stopMode = createRoot(dispose => {
    createEffect(
      syncMode,
      (mode, prior) => {
        if (prior === undefined) return
        untrack(() => {
          for (const group of options.documents.tabGroups.list()) {
            if (!group.savedGroupId || hasPendingChange(group.savedGroupId)) continue
            const change = options.documents.tabGroups.captureMembership(group.id)
            if (change) queueChange(change)
          }
          if (mode === 'live') for (const id of pending.now.keys()) track(syncSaved(id, true))
        })
      },
      { defer: true }
    )
    return dispose
  })
  /** Wait for in-flight serialization/writes; manual layouts remain unpublished. */
  async function flushSync(): Promise<void> {
    if (syncModeNow() === 'live') for (const id of pending.now.keys()) track(syncSaved(id, true))
    while (syncing.size) await Promise.all([...syncing])
  }
  async function save(groupId: string, name?: string): Promise<string | null> {
    const admitted = scope()
    if (!admitted) return null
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
        if (!tab) return null
        members.push(savedView(tab))
      }
      const now = Date.now()
      const existing = (await admitted.store.list()).find(group => group.id === savedId)
      if (!current()) return null
      const pane = options.documents.groupStore.getGroup(record.paneId)
      const label = name?.trim() || existing?.name || record.label
      const value: SavedTabGroup = {
        id: savedId,
        name: label,
        ...layoutOf(record, pane?.activeTabId ?? null, members),
        label: record.featureKey ? record.label : label,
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
  }
  async function editBookmark(id: string, name: string | null): Promise<boolean> {
    const admitted = scope()
    if (!admitted) return false
    try {
      const changed =
        name === null ? await admitted.store.remove(id) : await admitted.store.rename(id, name)
      if (!admitted.current()) return false
      if (changed && name === null) {
        forgetPending(id)
        for (const group of options.documents.tabGroups.list()) {
          if (group.savedGroupId === id) options.documents.tabGroups.linkSaved(group.id, null)
        }
      }
      await reload()
      return admitted.current() && changed
    } catch (cause) {
      if (admitted.current()) fail(cause)
      return false
    }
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
  type OpenOptions = { path?: string; isCurrent?: () => boolean }
  async function openRequest(
    id: string | null,
    { path, isCurrent }: OpenOptions
  ): Promise<string | null> {
    const admitted = scope()
    const byFile = id === null
    if (!admitted || (byFile && isCurrent?.() === false)) return null
    const request = ++opening
    const current = () => admitted.current() && request === opening && (isCurrent?.() ?? true)
    setLoading(true)
    writeError(null)
    try {
      if (id === null && path !== undefined) {
        // Most files have no bookmark. Refresh external edits for the next click.
        if (loaded && !syncing.size && !savedTabGroupForFile(savedGroups.now, path)) {
          void reload()
          return null
        }
        await flushSync()
        if (!current()) return null
        const candidates = await admitted.store.list()
        if (!current()) return null
        const match = savedTabGroupForFile(
          candidates,
          path,
          preferredSavedGroupsForFile(options.documents, path)
        )
        if (!match) return null
        id = match.id
      }
      // A concurrent edit can remove the requested file from the selected bookmark.
      await flushSync()
      if (!current()) return null
      const saved = (await admitted.store.list()).find(group => group.id === id)
      if (
        !current() ||
        !saved ||
        (path && !saved.members.some(member => sameDocumentPath(member.memberPath, path)))
      )
        return null
      const result = await restoreSavedTabGroup(
        options,
        saved,
        current,
        syncModeNow() === 'manual' && hasPendingChange(saved.id),
        path
      )
      if (!byFile) return result
      if (!result || !current()) return null
      const active = options.documents.groupStore.getActiveTab()
      return active &&
        sameDocumentPath(options.documents.editors.tabs.tabGroupMemberPath(active), path)
        ? active.id
        : null
    } catch (cause) {
      if (current()) fail(cause)
      return null
    } finally {
      if (request === opening) setLoading(false)
    }
  }
  function dispose() {
    disposed = true
    opening++
    store = null
    setLoading(() => false)
    stopOwner?.()
    stop()
    stopMembership()
    stopMode()
    pending.set(new Map())
    writingCounts.set(new Map())
  }
  if (getOwner()) onCleanup(dispose)
  return {
    listNow: () => savedGroups.now,
    list: () => savedGroups.value,
    loading,
    error,
    syncMode,
    hasPending,
    isSyncing,
    syncSaved,
    syncOpenGroup,
    save,
    rename: (id: string, name: string) => editBookmark(id, name),
    renameOpenGroup,
    remove: (id: string) => editBookmark(id, null),
    open: (id: string, options: OpenOptions = {}) => openRequest(id, options),
    openForFile: (path: string, isCurrent?: () => boolean) =>
      openRequest(null, { path, isCurrent }),
    reload,
    flushSync,
    dispose
  }
}
export type SavedTabGroups = ReturnType<typeof useSavedTabGroups>
export const SavedTabGroupsKey = createContext<SavedTabGroups | null>(null, 'SavedTabGroups')

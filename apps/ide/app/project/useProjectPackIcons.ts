import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  runWithOwner,
  type Accessor
} from '@solidjs/signals'
import type {
  OpenedProject,
  ProjectCatalogEntry,
  ProjectFileSystem
} from '@salplabs/ide-runtime/protocol'
import type { AssetChangeBus } from '@salplabs/asset-source'
import {
  deletePackIcons,
  loadPackIconCache,
  packIconToCacheEntry,
  storePackIcon,
  type CachedPackIcon
} from '../utils/packIconCache'
import { readProjectPackIcon } from '../utils/projectPackIcon'

export type ProjectPackIcon = { url: string; pixelated: boolean }
const ICON_SOURCE_PATH = /(?:^|\/)(?:pack_icon\.png|config\.json)$/i

/** Library icons share one native publication per catalog batch. */
export function useProjectPackIcons(options: {
  projects: Accessor<readonly ProjectCatalogEntry[]>
  catalogBusy: Accessor<boolean>
  current: Accessor<OpenedProject | null>
  assetChanges: AssetChangeBus
  fileSystem(project: ProjectCatalogEntry): Promise<ProjectFileSystem | null>
}) {
  const [icons, publishIcons] = createSignal<Record<string, ProjectPackIcon>>({})
  const cache = new Map<string, CachedPackIcon>()
  const pending = new Map<string, Promise<void>>()
  const rerun = new Map<string, ProjectFileSystem>()
  const checked = new Set<string>()
  let active = true
  let ready = false
  let published: Record<string, ProjectPackIcon> = {}
  onCleanup(() => {
    active = false
    rerun.clear()
  })

  function publish() {
    if (!active) return
    const next: Record<string, ProjectPackIcon> = {}
    for (const [id, icon] of cache) {
      if (!icon.dataUrl) continue
      const previous = published[id]
      next[id] =
        previous?.url === icon.dataUrl && previous.pixelated === icon.pixelated
          ? previous
          : { url: icon.dataUrl, pixelated: icon.pixelated }
    }
    if (
      Object.keys(next).length === Object.keys(published).length &&
      Object.entries(next).every(([id, icon]) => published[id] === icon)
    )
      return
    published = next
    runWithOwner(null, () => publishIcons(next))
  }

  function refresh(projectId: string, fs: ProjectFileSystem, immediate = true): Promise<void> {
    const existing = pending.get(projectId)
    if (existing) {
      rerun.set(projectId, fs)
      return existing
    }
    const work = (async () => {
      try {
        const bytes = await readProjectPackIcon(fs)
        if (!active) return
        const entry = bytes
          ? await packIconToCacheEntry(bytes)
          : { dataUrl: null, pixelated: false, updatedAt: Date.now() }
        if (!active) return
        cache.set(projectId, entry)
        if (immediate) publish()
        await storePackIcon(projectId, entry)
      } catch {
        // Unreadable icons retain their cached image or project monogram.
      } finally {
        pending.delete(projectId)
        const next = rerun.get(projectId)
        rerun.delete(projectId)
        if (active && next) void refresh(projectId, next)
      }
    })()
    pending.set(projectId, work)
    return work
  }

  async function fillMissing(projects: readonly ProjectCatalogEntry[]) {
    const missing = projects.filter(
      project =>
        !cache.get(project.id)?.dataUrl &&
        !checked.has(project.id) &&
        project.permission === 'granted'
    )
    for (const project of missing) checked.add(project.id)
    await Promise.all(
      missing.map(async project => {
        const fs = await options.fileSystem(project).catch(() => null)
        if (active && fs) await refresh(project.id, fs, false)
      })
    )
    publish()
  }

  function syncCatalog(projects: readonly ProjectCatalogEntry[], loading: boolean) {
    if (!active || !ready || loading) return
    const ids = new Set(projects.map(project => project.id))
    const stale = [...cache.keys()].filter(id => !ids.has(id))
    if (stale.length) {
      for (const id of stale) cache.delete(id)
      publish()
      void deletePackIcons(stale).catch(() => undefined)
    }
    void fillMissing(projects)
  }

  const stored = createMemo<Map<string, CachedPackIcon> | null>(
    () => loadPackIconCache().catch(() => new Map<string, CachedPackIcon>()),
    { loadingValue: null }
  )
  createEffect(
    () => ({ entries: stored(), projects: options.projects(), loading: options.catalogBusy() }),
    ({ entries, projects, loading }) => {
      if (!entries || !active) return
      if (!ready) {
        for (const [id, icon] of entries) if (!cache.has(id)) cache.set(id, icon)
        ready = true
        publish()
      }
      syncCatalog(projects, loading)
    }
  )
  let currentRefreshTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    if (currentRefreshTimer !== undefined) clearTimeout(currentRefreshTimer)
  })
  createEffect(options.current, opened => {
    if (currentRefreshTimer !== undefined) {
      clearTimeout(currentRefreshTimer)
      currentRefreshTimer = undefined
    }
    if (!opened) return
    if (cache.has(opened.id)) {
      // Cached pack icon is already rendered; refresh off the startup critical path.
      currentRefreshTimer = setTimeout(() => {
        currentRefreshTimer = undefined
        if (active) void refresh(opened.id, opened.fs)
      }, 2000)
      return
    }
    void refresh(opened.id, opened.fs)
  })
  const unsubscribe = options.assetChanges.subscribe(change => {
    const opened = options.current()
    if (opened && ICON_SOURCE_PATH.test(change.path)) void refresh(opened.id, opened.fs)
  })
  onCleanup(unsubscribe)
  return icons
}

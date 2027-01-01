import { createEffect, createSignal, untrack } from '@solidjs/signals'
import {
  configuredWorldDirectories,
  DEFAULT_WORLD_DIRECTORY,
  listConfiguredWorlds,
  type WorldEntry
} from '@salplabs/ide-runtime/browser/shell'
import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import type { useProjectWorkspace } from '~/composables/useProjectWorkspace'
import type { NotificationSink } from '~/utils/notifications'
import { captureProjectOperation } from '~/utils/projectOperation'
import type { TemplateExportTarget, WorldDiscoveryStatus } from '~/utils/templateExport'

type WorldProject = {
  workspace: ReturnType<typeof useProjectWorkspace>
  documents: IdeDocuments
}

export function createWorldDiscovery({
  workspace,
  documents,
  allowed
}: WorldProject & {
  allowed(): boolean
}) {
  const [installed, setInstalled] = createSignal<WorldEntry[]>([])
  const [targets, setTargets] = createSignal<TemplateExportTarget[]>([])
  const [status, setStatus] = createSignal<WorldDiscoveryStatus>('searching')
  let scope: { project: unknown; runtime: unknown } | null = null
  let latest = 0

  async function refresh() {
    const request = ++latest
    const opened = workspace.currentProject()
    const runtime = workspace.snapshot().runtimeKind
    const operation = captureProjectOperation(workspace.currentProject, documents)
    const stillCurrent = () =>
      request === latest &&
      workspace.snapshot().runtimeKind === runtime &&
      workspace.currentProject() === opened &&
      (!opened || operation?.isCurrent() === true)
    // Clear the lists only for another project or runtime. Other refreshes keep them, to avoid
    // flicker.
    if (scope?.project !== opened || scope.runtime !== runtime) {
      scope = { project: opened, runtime }
      setInstalled([])
      setTargets([])
      setStatus('searching')
    }
    let failed = false
    const settle = () => setStatus(failed ? 'failed' : 'ready')
    async function projectTargets(): Promise<TemplateExportTarget[]> {
      if (!opened || !stillCurrent()) return []
      try {
        const worlds =
          runtime === 'tauri'
            ? await listConfiguredWorlds(opened.locationKey)
            : await listConfiguredWorlds(operation!.fs)
        if (!stillCurrent()) return []
        return worlds.map(world => ({
          name: world.name,
          path: world.path,
          location: 'project' as const
        }))
      } catch {
        failed = true
        return []
      }
    }
    const configured = projectTargets()
    if (runtime !== 'tauri') {
      setInstalled([])
      const targets = await configured
      if (!stillCurrent()) return
      setTargets(targets)
      settle()
      return
    }
    try {
      const desktop = await import('@salplabs/ide-runtime/desktop')
      const [listing, targets] = await Promise.all([
        opened ? desktop.listNativeWorlds(opened.locationKey) : desktop.listNativeMinecraftWorlds(),
        configured
      ])
      if (!stillCurrent()) return
      setInstalled(listing.minecraftWorlds)
      const installed = listing.minecraftWorlds.map(world => ({
        name: world.name,
        displayName: world.displayName,
        path: world.path,
        location: 'minecraft' as const
      }))
      setTargets([...targets, ...installed])
      settle()
    } catch {
      if (!stillCurrent()) return
      failed = true
      setInstalled([])
      const targets = await configured
      if (!stillCurrent()) return
      setTargets(targets)
      settle()
    }
  }

  createEffect(
    () =>
      [
        allowed(),
        workspace.runtimeKind(),
        workspace.project(),
        documents.activationRevision()
      ] as const,
    ([enabled]) => {
      if (enabled) void untrack(refresh)
    }
  )
  return {
    installed,
    targets,
    status,
    refresh,
    onAppMenuOpen(groupId: string) {
      if (groupId === 'Build' || groupId === 'Run') void refresh()
    }
  }
}

export function createWorldFolders({
  workspace,
  documents,
  toast
}: WorldProject & {
  toast: NotificationSink
}) {
  const [roots, setRoots] = createSignal<string[]>([DEFAULT_WORLD_DIRECTORY])
  async function refresh() {
    const opened = workspace.currentProject()
    if (!opened) {
      setRoots([DEFAULT_WORLD_DIRECTORY])
      return
    }
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    try {
      const roots = await configuredWorldDirectories(operation.fs)
      if (operation.isCurrent()) setRoots(roots)
    } catch (error) {
      if (operation.isCurrent()) throw error
    }
  }
  createEffect(
    () => [workspace.project(), documents.activationRevision()] as const,
    () => {
      void untrack(refresh).catch(error =>
        toast.add({
          title: 'Could not read the project’s world folders',
          description: hostErrorFromUnknown(error).message,
          color: 'error'
        })
      )
    }
  )
  return { roots, refresh }
}

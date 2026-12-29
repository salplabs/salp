import { createEffect, createMemo, createSignal, runWithOwner, onCleanup } from '@solidjs/signals'
import { assertPhase, createGenerationGate, type GenerationGate } from '@salpland/task-queue'

import { listConfiguredWorlds, openMinecraftWorld } from '@salpland/ide-runtime/browser'
import type {
  BdsWorlds,
  WorldEntry,
  WorldsList,
  WorldSyncDirection,
  WorldSyncPlan
} from '@salpland/ide-runtime/protocol'
import { useIdePrefs } from '~/composables/useIdePrefs'
import { syncActionLabel } from '~/utils/worldSync'
import { projectRelativeDocumentPath } from '~/workbench/editor/documentIdentity'
import type {
  WorldAction,
  WorldsPanelCommands,
  WorldsPanelSnapshot,
  WorldRow
} from '../../panels/contracts'
import { usePanelOwner, type PanelDependencies } from './owner'
import { writeClipboardText } from '@salpland/ui'

/** Private worlds panel phase. confirm/runBusy/refreshList own gates. */

type WorldsPanelPhase = 'idle' | 'confirming' | 'busy'
type WorldsConfirmHandle = {
  readonly id: number
  readonly kind: string
  readonly listAdmission: number
}
type WorldsPanelMachine = {
  phase: WorldsPanelPhase
  gate: GenerationGate
  listGate: GenerationGate
  busyPath: string | null
  confirmation: WorldsConfirmHandle | null
}

function initialWorldsPanel(): WorldsPanelMachine {
  return {
    phase: 'idle',
    gate: createGenerationGate(),
    listGate: createGenerationGate(),
    busyPath: null,
    confirmation: null
  }
}

function confirm(
  state: WorldsPanelMachine,
  kind: string
): { state: WorldsPanelMachine; handle: WorldsConfirmHandle } {
  const handle: WorldsConfirmHandle = {
    id: state.gate.bump(),
    kind,
    listAdmission: state.listGate.generation
  }
  return {
    state: { ...state, phase: 'confirming', confirmation: handle, busyPath: null },
    handle
  }
}

function beginWorldsBusy(
  state: WorldsPanelMachine,
  path: string,
  handle?: WorldsConfirmHandle | null
): WorldsPanelMachine {
  assertPhase(state.phase, ['idle', 'confirming', 'busy'] as const, 'busy')
  if (handle && state.confirmation && state.confirmation.id !== handle.id) return state
  return {
    ...state,
    phase: 'busy',
    busyPath: path,
    confirmation: null
  }
}

function finishWorldsBusy(state: WorldsPanelMachine): WorldsPanelMachine {
  if (state.phase !== 'busy') return state
  return { ...state, phase: 'idle', busyPath: null }
}

function clearWorldsConfirm(state: WorldsPanelMachine): WorldsPanelMachine {
  if (state.phase !== 'confirming') return state
  return { ...state, phase: 'idle', confirmation: null }
}

function bumpWorldsList(state: WorldsPanelMachine): { state: WorldsPanelMachine; token: number } {
  const token = state.listGate.bump()
  return { state, token }
}

/** Installed worlds are known by the name Minecraft shows, not by their folder. */
const shownName = (world: Pick<WorldEntry, 'name' | 'displayName'>) =>
  world.displayName ?? world.name

const NO_ROOTS: WorldsPanelSnapshot['minecraftRoots'] = []

export function useWorldsPanel(options: PanelDependencies & { active?: () => boolean }) {
  const host = options.host
  const owner = usePanelOwner(options)
  const { worldSyncBackup } = useIdePrefs()

  let panel: WorldsPanelMachine = initialWorldsPanel()
  type Pending = {
    handle: WorldsConfirmHandle
    row: WorldRow
    admission: ReturnType<typeof owner.capture>
    projectPath: string | null
    kind: 'sync' | 'delete' | 'pushServer'
    plan?: WorldSyncPlan
    direction?: WorldSyncDirection
    backup: boolean
  }

  const draft = {
    listing: null as (WorldsList & { server: BdsWorlds | null; current(): boolean }) | null,
    previews: {} as Record<string, string>,
    filter: '',
    loading: false,
    busy: null as { path: string; current(): boolean } | null,
    error: null as string | null,
    confirmation: null as Pending | null
  }
  const [read, publish] = createSignal({ ...draft })
  const commit = (edit: (state: typeof draft) => void) => {
    edit(draft)
    runWithOwner(null, () => publish({ ...draft }))
  }
  const available = createMemo(() =>
    host.runtimeKind === 'tauri' ? !!host.projectPath : !!host.fs
  )
  const canSync = createMemo(
    () => host.runtimeKind === 'tauri' && !!read().listing?.minecraftRoots.length
  )
  const serverAvailable = createMemo(() => host.runtimeKind === 'tauri' && !!host.projectPath)
  const matches = (name: string) => name.toLowerCase().includes(read().filter.toLowerCase())
  const rows = createMemo<WorldRow[]>(() => [
    ...(
      [
        ['project', read().listing?.projectWorlds ?? []],
        ['minecraft', read().listing?.minecraftWorlds ?? []]
      ] as const
    ).flatMap(([location, worlds]) =>
      worlds
        .filter(world => matches(world.name) || matches(world.displayName ?? ''))
        .sort((left, right) => shownName(left).localeCompare(shownName(right)))
        .map(world => ({
          key: `${location}:${world.path}`,
          name: world.name,
          displayName: world.displayName,
          edition: world.edition,
          path: world.path,
          subtitle:
            location === 'project'
              ? relative(world.path)
              : (world.path.split(/[\\/]/).at(-1) ?? world.path),
          location,
          preview: read().previews[world.path],
          busy: read().busy?.path === world.path
        }))
    ),
    ...(read().listing?.server?.worlds ?? [])
      .filter(world => matches(world.name))
      .map(world => ({
        key: `server:${world.path}`,
        name: world.name,
        path: world.path,
        location: 'server' as const,
        active: world.active,
        subtitle:
          [world.active ? 'Server world' : null, world.displayName].filter(Boolean).join(' · ') ||
          'Dedicated server',
        preview: read().previews[world.path],
        busy: read().busy?.path === world.path
      }))
  ])
  const revoke = () => {
    for (const url of Object.values(draft.previews)) URL.revokeObjectURL(url)

    commit(state => {
      state.previews = {}
    })
  }
  const relative = (path: string, projectPath = host.projectPath) =>
    projectPath ? projectRelativeDocumentPath(path, projectPath) : path
  async function preview(
    world: WorldEntry,
    listToken: number,
    admission: ReturnType<typeof owner.capture>,
    fs: typeof host.fs,
    projectPath: string | null
  ) {
    try {
      let bytes: Uint8Array
      let mime: string
      if (projectPath && host.runtimeKind === 'tauri') {
        const icon = await (
          await import('@salpland/ide-runtime/desktop')
        ).loadNativeWorldIcon(projectPath, world.path)
        if (!icon) return
        bytes = icon.bytes

        mime = icon.mime
      } else {
        if (!fs) return
        let path: string | null = null
        for (const name of ['world_icon.jpeg', 'world_icon.png']) {
          if (!admission.current()) return
          if (await fs.exists(`${world.path}/${name}`).catch(() => false)) {
            path = `${world.path}/${name}`

            break
          }
        }
        if (!path || !admission.current()) return
        bytes = await fs.readBytes(path)

        mime = path.endsWith('.png') ? 'image/png' : 'image/jpeg'
      }
      if (!panel.listGate.isCurrent(listToken) || !admission.current()) return
      if (draft.previews[world.path]) URL.revokeObjectURL(draft.previews[world.path]!)
      commit(state => {
        state.previews = {
          ...draft.previews,
          [world.path]: URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }))
        }
      })
    } catch {
      /* Missing icons use the shared media-row tile. */
    }
  }
  async function refreshList() {
    const bumped = bumpWorldsList(panel)
    panel = bumped.state
    const listToken = bumped.token
    const admission = owner.capture()
    const fs = host.fs
    const projectPath = host.projectPath
    const desktop = host.runtimeKind === 'tauri'
    if (!admission.current()) return
    commit(state => {
      state.error = null
    })
    if (!available()) {
      commit(state => {
        state.listing = null
      })

      revoke()

      commit(state => {
        state.loading = false
      })

      return
    }
    commit(state => {
      state.loading = true
    })
    try {
      let next: WorldsList
      let serverWorlds: BdsWorlds | null = null
      if (desktop && projectPath) {
        const native = await import('@salpland/ide-runtime/desktop')
        if (!admission.current()) return
        // Native listing, configured project worlds, and BDS server worlds are independent IPC round-trips.
        const [listing, projectWorlds, server] = await Promise.all([
          native.listNativeMinecraftWorlds(),
          listConfiguredWorlds(projectPath),
          native.nativeBdsServer.worlds(projectPath).catch(() => null)
        ])
        next = { ...listing, projectWorlds }
        serverWorlds = server
      } else
        next = {
          projectWorlds: await listConfiguredWorlds(fs!),
          minecraftWorlds: [],
          minecraftRoots: []
        }
      if (!panel.listGate.isCurrent(listToken) || !admission.current()) return
      revoke()

      commit(state => {
        state.listing = { ...next, server: serverWorlds, current: admission.current }
      })
      void Promise.all(
        [...next.projectWorlds, ...next.minecraftWorlds].map(world =>
          preview(world, listToken, admission, fs, projectPath)
        )
      )
    } catch (cause) {
      if (panel.listGate.isCurrent(listToken) && admission.current()) {
        commit(state => {
          state.error = cause instanceof Error ? cause.message : String(cause)
        })

        commit(state => {
          state.listing = null
        })
      }
    } finally {
      if (panel.listGate.isCurrent(listToken) && admission.current())
        commit(state => {
          state.loading = false
        })
    }
  }
  async function runBusy(
    row: WorldRow,
    task: (admission: ReturnType<typeof owner.capture>) => Promise<unknown>,
    handle?: WorldsConfirmHandle | null
  ) {
    if (draft.busy || owner.disposed) return
    const admission = owner.capture()
    panel = beginWorldsBusy(panel, row.path, handle)
    commit(state => {
      state.busy = { path: row.path, current: admission.current }
    })
    try {
      await task(admission)
    } catch (cause) {
      if (admission.current()) owner.report(cause)
    } finally {
      if (admission.current()) {
        panel = finishWorldsBusy(panel)
        commit(state => {
          state.busy = null
        })
      }
    }
  }
  const act = (key: string, action: WorldAction) => {
    const row = rows().find(row => row.key === key)
    if (!row || !draft.listing?.current() || owner.disposed || draft.busy) return
    const projectPath = host.projectPath
    const backup = worldSyncBackup()
    if (action === 'delete' || action === 'pushServer') {
      if (
        host.runtimeKind !== 'tauri' ||
        (action === 'pushServer' && (row.location === 'server' || !serverAvailable()))
      )
        return
      const started = confirm(panel, action)
      panel = started.state
      commit(state => {
        state.confirmation = {
          handle: started.handle,
          row,
          admission: owner.capture(),
          projectPath,
          kind: action,
          backup
        }
      })

      return
    }
    if (row.location === 'server') {
      owner.run(() =>
        runBusy(row, async admission => {
          if (action === 'reveal') await host.revealNativePath?.(row.path)
          else if (action === 'open' && projectPath && !row.active) {
            const native = await import('@salpland/ide-runtime/desktop')
            if (!admission.current()) return
            await native.nativeBdsServer.selectWorld(projectPath, row.name)
            if (admission.current()) await refreshList()
          }
        })
      )
      return
    }
    owner.run(() =>
      runBusy(row, async admission => {
        if (action === 'push' || action === 'pull') {
          if (!projectPath || host.runtimeKind !== 'tauri' || (action === 'push' && !canSync()))
            return
          const native = await import('@salpland/ide-runtime/desktop')
          if (!admission.current()) return
          const direction = action
          const plan = await native.planNativeWorldSync(projectPath, {
            direction,
            worldName: row.name,
            backup
          })
          if (admission.current()) {
            const started = confirm(panel, 'sync')
            panel = started.state
            commit(state => {
              state.confirmation = {
                handle: started.handle,
                row,
                admission,
                projectPath,
                kind: 'sync',
                direction,
                plan,
                backup
              }
            })
          }
        } else if (action === 'open') {
          if (row.location === 'project') host.previewWorld(row.path)
          else await openMinecraftWorld(row.name, row.edition)
        } else if (action === 'revealExplorer')
          host.revealInExplorer(relative(row.path, projectPath))
        else if (action === 'reveal')
          await (row.location === 'minecraft'
            ? host.revealNativePath?.(row.path)
            : host.revealInFileManager?.(relative(row.path, projectPath)))
        else {
          if (row.location === 'server') return
          const target = { name: row.name, path: row.path, location: row.location }
          if (action === 'export') await host.exportWorld(target)
          else await host.exportWorldTemplate(target)
        }
      })
    )
  }
  const commands: WorldsPanelCommands = {
    refresh() {
      owner.run(refreshList)
    },
    filter(value) {
      if (!owner.disposed)
        commit(state => {
          state.filter = value
        })
    },
    create() {
      if (!owner.disposed && available() && host.worldRoots[0]) host.createWorld(host.worldRoots[0])
    },
    createServer() {
      if (!owner.disposed && serverAvailable()) host.createServerWorld()
    },
    openServer() {
      if (!owner.disposed && serverAvailable()) host.openServerPanel()
    },
    act,
    async settle(handleId, confirmed) {
      const pending = draft.confirmation
      if (!pending || handleId !== pending.handle.id || draft.busy) return
      panel = clearWorldsConfirm(panel)
      commit(state => {
        state.confirmation = null
      })
      if (!confirmed || !pending.admission.current()) return
      await runBusy(
        pending.row,
        async () => {
          const native = await import('@salpland/ide-runtime/desktop')
          if (!pending.admission.current()) return
          if (pending.kind === 'pushServer') {
            if (pending.projectPath)
              await native.nativeBdsServer.pushWorld(pending.projectPath, pending.row.path, {
                replace: true
              })
          } else if (pending.kind === 'delete' && pending.row.location === 'server') {
            if (pending.projectPath)
              await native.nativeBdsServer.deleteWorld(pending.projectPath, pending.row.name)
          } else if (pending.kind === 'delete') {
            if (pending.row.location === 'minecraft')
              await native.deleteInstalledWorld(pending.row.path)
            else if (pending.projectPath)
              await native.deleteConfiguredWorld(pending.projectPath, pending.row.path)
          } else if (pending.projectPath && pending.plan) {
            await native.executeNativeWorldSync(pending.projectPath, pending.plan)
          }
          if (pending.admission.current()) await refreshList()
        },
        pending.handle
      )
    },
    prepareMenu(key) {
      const row = rows().find(row => row.key === key)
      if (!row) return owner.menu([])
      const item = (label: string, icon: string, action: WorldAction, disabled = false) => ({
        label,
        icon,
        disabled: disabled || !!draft.busy,
        run: () => act(row.key, action)
      })
      if (row.location === 'server') {
        return owner.menu([
          [item(row.active ? 'Active' : 'Activate', 'circle-check', 'open', !!row.active)],
          [
            item('Reveal in File Manager', 'folder-open', 'reveal', !host.revealNativePath),
            {
              label: 'Copy Name',
              icon: 'copy',
              run: () => writeClipboardText(row.name)
            }
          ],
          [{ ...item('Delete…', 'trash-2', 'delete'), danger: true }]
        ])
      }
      return owner.menu([
        [
          item(row.location === 'project' ? 'Open Preview' : 'Open in Minecraft', 'eye', 'open'),
          item(
            row.location === 'project' ? 'Push to Minecraft…' : 'Pull into Project…',
            row.location === 'project' ? 'upload' : 'download',
            row.location === 'project' ? 'push' : 'pull',
            row.location === 'project' ? !canSync() : !host.projectPath
          )
        ],
        [item('Push to Server…', 'server', 'pushServer', !serverAvailable())],
        [
          item('Export .mcworld', 'globe', 'export'),
          item('Export .mctemplate', 'package', 'template'),
          { label: 'Copy Name', icon: 'copy', run: () => writeClipboardText(row.name) }
        ],
        [
          item(
            'Reveal in File Manager',
            'folder-open',
            'reveal',
            row.location === 'minecraft' ? !host.revealNativePath : !host.revealInFileManager
          ),
          item('Reveal in Explorer', 'locate-fixed', 'revealExplorer', row.location !== 'project'),
          { ...item('Delete…', 'trash-2', 'delete', host.runtimeKind !== 'tauri'), danger: true }
        ]
      ])
    },
    runMenu: owner.runMenu
  }
  let worldsActivated = false
  createEffect(
    () =>
      [
        options.active ? options.active() : true,
        host.fs,
        host.projectPath,
        host.runtimeKind,
        host.refreshRevision,
        owner.revision[0]()
      ] as const,
    ([active]) => {
      const retired = draft.listing && !draft.listing.current()
      if (retired) revoke()
      commit(state => {
        if (retired) state.listing = null
        panel = clearWorldsConfirm(panel)
        state.confirmation = null
        // A retired action can no longer clear its own busy phase.
        if (state.busy && !state.busy.current()) {
          panel = finishWorldsBusy(panel)
          state.busy = null
        }
      })

      if (!active && !worldsActivated) return
      worldsActivated = true
      owner.run(refreshList)
    }
  )
  onCleanup(() => {
    bumpWorldsList(panel)

    revoke()
  })
  const total = createMemo(() => {
    const { listing } = read()
    return listing
      ? listing.projectWorlds.length +
          listing.minecraftWorlds.length +
          (listing.server?.worlds.length ?? 0)
      : 0
  })
  const confirmation = createMemo<WorldsPanelSnapshot['confirmation']>(() => {
    const pending = read().confirmation
    return pending
      ? {
          token: pending.handle.id,
          kind: pending.kind,
          name: shownName(pending.row),
          plan: pending.plan,
          action:
            pending.kind === 'pushServer'
              ? 'Push'
              : pending.plan
                ? syncActionLabel(pending.plan)
                : 'Delete',
          description:
            pending.kind === 'pushServer'
              ? 'Copies the world to the dedicated server. A server world with the same name is replaced; a running server on that world restarts.'
              : pending.plan
                ? `${pending.plan.source} → ${pending.plan.destination}.${pending.plan.destinationExists ? ' The destination will be overwritten.' : ''}${pending.backup ? ' A timestamped backup is kept.' : ''}`
                : 'This permanently removes the world and its files.'
        }
      : null
  })
  const state: WorldsPanelSnapshot = {
    get revision() {
      return owner.revision[0]()
    },
    get loading() {
      return read().loading
    },
    get error() {
      return read().error
    },
    get available() {
      return available()
    },
    get desktop() {
      return host.runtimeKind === 'tauri'
    },
    get listed() {
      return read().listing !== null
    },
    get total() {
      return total()
    },
    get projectRoot() {
      return host.worldRoots[0] ?? null
    },
    get minecraftRoots() {
      return read().listing?.minecraftRoots ?? NO_ROOTS
    },
    get filter() {
      return read().filter
    },
    get rows() {
      return rows()
    },
    get canCreate() {
      return available() && !!host.worldRoots[0]
    },
    get canSync() {
      return canSync()
    },
    get busy() {
      return !!read().busy
    },
    get serverAvailable() {
      return serverAvailable()
    },
    get confirmation() {
      return confirmation()
    }
  }
  return { state, commands }
}

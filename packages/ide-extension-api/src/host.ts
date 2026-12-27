import type {
  CommandContribution,
  Dispose,
  ExtensionConfirmation,
  ExtensionRenderer,
  FileActionContribution,
  FileOpenerContribution,
  ProjectFiles,
  SidebarContribution,
  TabContribution,
  UiExtensionServices,
  UiExtensionActivate,
  UiExtensionManifest,
  UiExtensionHostOptions,
  UiExtensionHostPorts,
  UiExtensionSnapshot,
  WindowContribution
} from './contracts'
import { matchesFiles } from './glob'
import { createExtensionLifetime, extensionKey, type ExtensionLifetime } from './lifetime'
import { extensionStorage } from './storage'
import { activateWithServices } from './services'

type Owned<T> = { value: T; scope: ExtensionLifetime; extensionId: string }
/** Trusted bundled code only. Installed script loading and sandboxing are separate capabilities. */
export function createUiExtensionHost(options: UiExtensionHostOptions = {}) {
  const definitions = new Map<
    string,
    { manifest: UiExtensionManifest; activate: UiExtensionActivate }
  >()
  const scopes = new Map<string, ExtensionLifetime>()
  const failures = new Map<string, string>()
  const commands = new Map<string, Owned<CommandContribution>>()
  const sidebars = new Map<string, Owned<SidebarContribution>>()
  const windows = new Map<string, Owned<WindowContribution>>()
  const fileActions = new Map<string, Owned<FileActionContribution>>()
  const fileOpeners = new Map<string, Owned<FileOpenerContribution>>()
  type PendingConfirmation = ExtensionConfirmation & {
    id: number
    extensionId: string
    resolve(confirmed: boolean): void
  }
  const confirmations: PendingConfirmation[] = []
  let confirmationIds = 0
  const tabs = new Map<string, Owned<TabContribution>>()
  const openWindows = new Set<string>()
  const listeners = new Set<() => void>()
  let ports: UiExtensionHostPorts | null = null
  let bindingId = 0
  const progressCalls = new Set<Dispose>()
  const retireProgress = () => {
    for (const release of [...progressCalls]) release()
  }
  const resourceCalls = new Set<AbortController>()
  const retireResourceCalls = () => {
    for (const controller of resourceCalls) controller.abort()
    resourceCalls.clear()
  }
  let disposed = false
  let depth = 0
  let changed = false
  let snapshot: UiExtensionSnapshot = {
    revision: 0,
    extensions: [],
    commands: [],
    sidebars: [],
    windows: [],
    fileActions: [],
    fileOpeners: [],
    confirmation: null
  }
  function publish() {
    if (depth) {
      changed = true
      return
    }
    changed = false
    snapshot = {
      revision: snapshot.revision + 1,
      extensions: [...definitions.values()].map(
        ({ manifest: { id, name, version, icon, description } }) => ({
          id,
          name,
          version,
          icon,
          description,
          enabled: scopes.get(id)?.active ?? false,
          error: failures.get(id) ?? null
        })
      ),
      commands: [...commands].map(
        ([
          id,
          {
            value: { run: _run, ...value },
            extensionId
          }
        ]) => ({ ...value, id, extensionId })
      ),
      sidebars: [...sidebars].map(
        ([
          id,
          {
            value: { render: _render, ...value },
            extensionId
          }
        ]) => ({ ...value, id, extensionId })
      ),
      windows: [...windows].map(
        ([
          id,
          {
            value: { render: _render, ...value },
            extensionId
          }
        ]) => ({ ...value, id, extensionId, open: openWindows.has(id) })
      ),
      fileActions: [...fileActions].map(
        ([
          id,
          {
            value: { run: _run, ...value },
            extensionId
          }
        ]) => ({ ...value, id, extensionId })
      ),
      fileOpeners: [...fileOpeners].map(
        ([
          id,
          {
            value: { open: _open, ...value },
            extensionId
          }
        ]) => ({ ...value, id, extensionId })
      ),
      confirmation: confirmations[0]
        ? (({ resolve: _resolve, ...ticket }) => ticket)(confirmations[0])
        : null
    }
    for (const listener of [...listeners]) listener()
  }
  function batch<T>(work: () => T): T {
    depth++
    try {
      return work()
    } finally {
      depth--
      if (!depth && changed) publish()
    }
  }
  function disable(id: string) {
    batch(() => {
      const scope = scopes.get(id)
      scopes.delete(id)
      try {
        scope?.dispose()
      } finally {
        publish()
      }
    })
  }
  function register<T extends { id: string }>(
    map: Map<string, Owned<T>>,
    owner: string,
    scope: ExtensionLifetime,
    value: T,
    cleanup?: Dispose
  ): Dispose {
    if (!scope.active) return () => {}
    const id = extensionKey(owner, value.id)
    if (map.has(id)) throw new Error(`Contribution already registered: ${id}`)
    const entry = { value, scope, extensionId: owner }
    map.set(id, entry)
    const release = scope.own(() => {
      if (map.get(id) === entry) map.delete(id)
      cleanup?.()
      publish()
    })
    publish()
    return release
  }
  function closeWindow(id: string) {
    if (openWindows.delete(id)) publish()
  }
  const makeServices = (id: string, scope: ExtensionLifetime): UiExtensionServices => ({
    own: dispose => scope.own(dispose),
    storage: extensionStorage(id, options.storage, () => scope.active),
    progress: {
      start(input) {
        const binding = ports
        if (!scope.active || !binding?.progress)
          throw new Error('Extension progress services are unavailable')
        const task = binding.progress.start(input)
        if (!scope.active || ports !== binding) {
          task.finish()
          throw new Error('Extension progress operation is stale')
        }
        let settled = false
        const release = scope.own(() => {
          settled = true
          task.finish()
          progressCalls.delete(release)
        })
        progressCalls.add(release)
        return {
          update(value) {
            if (!settled && scope.active && ports === binding) task.update(value)
          },
          finish: release,
          fail(message) {
            if (!settled) {
              task.fail(message)
              release()
            }
          }
        }
      }
    },
    settings: { open: target => (scope.active ? (ports?.openSettings?.(target) ?? false) : false) },
    files: projectFiles(scope),
    featureGroups: {
      get: path =>
        portCall(
          scope,
          binding => binding.featureGroups,
          'feature group',
          (host, signal) => host.get(path, signal)
        )
    },
    references: {
      get: path =>
        portCall(
          scope,
          binding => binding.references,
          'reference',
          (host, signal) => host.get(path, signal)
        )
    },
    dialogs: {
      confirm(confirmation) {
        if (!scope.active) return Promise.resolve(false)
        return new Promise<boolean>(resolve => {
          const ticket: PendingConfirmation = {
            ...confirmation,
            id: ++confirmationIds,
            extensionId: id,
            resolve: confirmed => {
              const index = confirmations.indexOf(ticket)
              if (index === -1) return
              confirmations.splice(index, 1)
              release()
              resolve(confirmed)
              publish()
            }
          }
          // Disabling the extension answers its open questions with "no".
          const release = scope.own(() => ticket.resolve(false))
          confirmations.push(ticket)
          publish()
        })
      }
    },
    fileActions: { register: value => register(fileActions, id, scope, value) },
    fileOpeners: { register: value => register(fileOpeners, id, scope, value) },
    resources: {
      listPacks: () => resourceCall(scope, host => host.listPacks()),
      listFiles: pack => resourceCall(scope, host => host.listFiles(pack)),
      openFile: (pack, path, caller) =>
        resourceCall(scope, (host, signal) => host.openFile(pack, path, signal), caller),
      importFiles: (pack, paths, caller) =>
        resourceCall(
          scope,
          (host, signal) => {
            if (!host.importFiles) throw new Error('Bulk import is unavailable')
            return host.importFiles(pack, paths, signal)
          },
          caller
        ),
      importFile: (pack, path, caller) =>
        resourceCall(scope, (host, signal) => host.importFile(pack, path, signal), caller),
      packsStatus: () =>
        scope.active ? (ports?.resources?.packsStatus?.() ?? 'installed') : 'installed',
      PacksNotice: props => {
        const Notice = scope.active ? ports?.resources?.PacksNotice : undefined
        return Notice ? Notice(props) : null
      }
    },
    commands: { register: value => register(commands, id, scope, value) },
    sidebars: {
      register: value => {
        if (!scope.active) return () => {}
        const key = extensionKey(id, value.id)
        if (sidebars.has(key)) throw new Error(`Contribution already registered: ${key}`)
        const { render: _render, ...metadata } = value
        const release = options.registerSidebar?.({ ...metadata, id: key })
        try {
          return register(sidebars, id, scope, value, release)
        } catch (cause) {
          release?.()
          throw cause
        }
      },
      show: local =>
        scope.active &&
        sidebars.get(extensionKey(id, local))?.scope === scope &&
        !!ports?.showSidebar(extensionKey(id, local))
    },
    tabs: {
      register: value =>
        register(tabs, id, scope, value, () => {
          ports?.tabs?.close(extensionKey(id, value.id))
        }),
      open: (local, path) => {
        const key = extensionKey(id, local)
        const entry = tabs.get(key)
        return !!(
          scope.active &&
          entry?.scope === scope &&
          ports?.tabs?.open({ ...entry.value, id: key }, path)
        )
      }
    },
    windows: {
      register: value =>
        register(windows, id, scope, value, () => {
          openWindows.delete(extensionKey(id, value.id))
        }),
      open: local => {
        const key = extensionKey(id, local)
        if (!scope.active || windows.get(key)?.scope !== scope) return false
        openWindows.add(key)
        publish()
        return true
      },
      close: local => {
        if (scope.active) closeWindow(extensionKey(id, local))
      }
    }
  })
  function projectFiles(scope: ExtensionLifetime): ProjectFiles {
    const call = <T>(
      work: (host: NonNullable<UiExtensionHostPorts['files']>, signal: AbortSignal) => Promise<T>
    ) => portCall(scope, binding => binding.files, 'file', work)
    const read = (path: string) => call((host, signal) => host.read(path, signal))
    return {
      icon: (path, fileType) =>
        (scope.active && ports?.files?.icon?.(path, fileType)) || { icon: 'i-lucide-file' },
      read,
      async readText(path) {
        const bytes = await read(path)
        return bytes && new TextDecoder().decode(bytes)
      },
      exists: async path => (await read(path)) !== null,
      write: files => call((host, signal) => host.write(files, signal)),
      editText: (path, change) =>
        call((host, signal) => {
          if (!host.editText) throw new Error('Editing project files is unavailable')
          return host.editText(path, change, signal)
        }),
      remove: path => call((host, signal) => host.remove(path, signal)),
      open: (path, options = {}) => call((host, signal) => host.open(path, options, signal))
    }
  }
  const resourceCall = <T>(
    scope: ExtensionLifetime,
    work: (host: NonNullable<UiExtensionHostPorts['resources']>, signal: AbortSignal) => Promise<T>,
    caller?: AbortSignal
  ) => portCall(scope, binding => binding.resources, 'resource', work, caller)
  async function portCall<P, T>(
    scope: ExtensionLifetime,
    port: (binding: UiExtensionHostPorts) => P | undefined,
    label: string,
    work: (host: P, signal: AbortSignal) => Promise<T>,
    caller?: AbortSignal
  ): Promise<T> {
    caller?.throwIfAborted()
    const binding = ports
    const host = binding && port(binding)
    if (!scope.active || !host) throw new Error(`Extension ${label} services are unavailable`)
    const controller = new AbortController()
    resourceCalls.add(controller)
    const release = scope.own(() => controller.abort())
    try {
      const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal
      const result = await work(host, signal)
      caller?.throwIfAborted()
      if (controller.signal.aborted || !scope.active || ports !== binding)
        throw new Error(`Extension ${label} operation is stale`)
      return result
    } finally {
      resourceCalls.delete(controller)
      release()
    }
  }
  async function enable(id: string) {
    if (disposed || scopes.get(id)?.active) return
    const definition = definitions.get(id)
    if (!definition) throw new Error(`Unknown bundled extension: ${id}`)
    const scope = createExtensionLifetime()
    scopes.set(id, scope)
    failures.delete(id)
    publish()
    if (!scope.active || scopes.get(id) !== scope) return
    try {
      const cleanup = await activateWithServices(definition.activate, makeServices(id, scope))
      if (cleanup) scope.own(cleanup)
    } catch (cause) {
      if (scopes.get(id) !== scope) return
      try {
        disable(id)
      } finally {
        failures.set(id, cause instanceof Error ? cause.message : String(cause))
        publish()
      }
    }
  }
  function commandRunner(id: string) {
    const command = commands.get(id)
    return async () => {
      if (!command?.scope.active || commands.get(id) !== command) return false
      await command.value.run()
      return true
    }
  }
  function contributionsFor<T extends { files: readonly string[] }>(
    map: Map<string, Owned<T>>,
    path: string
  ) {
    return [...map].flatMap(([id, entry]) =>
      entry.scope.active && matchesFiles(entry.value.files, path) ? [{ ...entry.value, id }] : []
    )
  }
  async function runFor<T>(
    map: Map<string, Owned<T>>,
    id: string,
    run: (value: T) => void | Promise<void>
  ) {
    const entry = map.get(id)
    if (!entry?.scope.active) return false
    await run(entry.value)
    return true
  }
  function renderer<T extends { render: ExtensionRenderer }>(
    map: Map<string, Owned<T>>,
    id: string
  ) {
    const entry = map.get(id)
    return entry?.scope.active ? entry.value.render : null
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    install(manifest: UiExtensionManifest, activate: UiExtensionActivate) {
      if (disposed) return () => {}
      const { id } = manifest
      extensionKey(id, 'validation')
      if (definitions.has(id)) throw new Error(`Extension already installed: ${id}`)
      const definition = { manifest, activate }
      definitions.set(id, definition)
      publish()
      return () => {
        if (definitions.get(id) !== definition) return
        batch(() => {
          disable(id)
          definitions.delete(id)
          failures.delete(id)
          publish()
        })
      }
    },
    enable,
    disable,
    bind(next: UiExtensionHostPorts) {
      if (disposed) return () => {}
      retireResourceCalls()
      retireProgress()
      for (const id of tabs.keys()) ports?.tabs?.close(id)
      ports = next
      const binding = ++bindingId
      return () => {
        if (binding === bindingId && ports === next) {
          retireResourceCalls()
          retireProgress()
          for (const id of tabs.keys()) next.tabs?.close(id)
          ports = null
        }
      }
    },
    sidebarRenderer: (id: string) => renderer(sidebars, id),
    windowRenderer: (id: string) => renderer(windows, id),
    closeWindow,
    closeSidebar(id: string) {
      if (sidebars.get(id)?.scope.active) ports?.hideSidebar?.(id)
    },
    commandRunner,
    runCommand: (id: string) => commandRunner(id)(),
    /** File actions whose globs match `path`, with their host-wide IDs. */
    fileActionsFor: (path: string) => contributionsFor(fileActions, path),
    runFileAction: (id: string, path: string) =>
      runFor(fileActions, id, action => action.run(path)),
    /** File openers whose globs match `path`, with their host-wide IDs. */
    fileOpenersFor: (path: string) => contributionsFor(fileOpeners, path),
    /** The opener that claims plain opens of `path`, if any. */
    defaultFileOpener: (path: string) =>
      contributionsFor(fileOpeners, path).find(opener => opener.default) ?? null,
    openFile: (id: string, path: string) => runFor(fileOpeners, id, opener => opener.open(path)),
    resolveConfirmation(id: number, confirmed: boolean) {
      confirmations.find(ticket => ticket.id === id)?.resolve(confirmed)
    },
    dispose() {
      if (disposed) return
      disposed = true
      const errors: unknown[] = []
      batch(() => {
        for (const id of [...scopes.keys()]) {
          try {
            disable(id)
          } catch (cause) {
            errors.push(cause)
          }
        }
        definitions.clear()
        ports = null
        publish()
      })
      listeners.clear()
      if (errors.length) throw new AggregateError(errors, 'Extension host cleanup failed')
    }
  }
}
export type UiExtensionHost = ReturnType<typeof createUiExtensionHost>

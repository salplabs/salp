import { Accessor, createEffect, createSignal, onCleanup, untrack } from '@solidjs/signals'

import { SerialQueue } from '@salplabs/task-queue'
import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'
import type {
  MinecraftEdition,
  BdsServerState,
  BdsSettings,
  BdsStatus,
  BdsVersions
} from '@salplabs/ide-runtime/protocol'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { NotificationSink } from '~/utils/notifications'

const LOG_LIMIT = 2_000
const ACTIVE_POLL_MS = 750
const IDLE_POLL_MS = 4_000

type BdsLogLevel = 'error' | 'warning' | 'info'
/** Frozen when logged, so every snapshot can share it. */
export type BdsLogEntry = Readonly<{ seq: number; text: string; level: BdsLogLevel }>

/** Bedrock content log and server lines carry their level as a bracketed tag. */
function bdsLogLevel(text: string): BdsLogLevel {
  if (/\b(ERROR|FATAL)\b|^Error:/.test(text)) return 'error'
  if (/\bWARN(ING)?\b/.test(text)) return 'warning'
  return 'info'
}

/** Status fields hold single values or string lists, so one level of comparison covers them. */
type StatusFields = Record<string, string | number | boolean | readonly string[] | undefined>

/**
 * Whether a poll answered nothing new. `logCursor` is left out: it
 * moves with every line and nothing shows it; the log follows the cursor `logs` returns.
 */
function sameStatus(a: BdsStatus | null, b: BdsStatus): boolean {
  if (!a) return false
  const before: StatusFields = a
  const after: StatusFields = b
  const keys = Object.keys(after)
  if (keys.length !== Object.keys(before).length) return false
  return keys.every(key => {
    const left = before[key]
    const right = after[key]
    if (left === right || key === 'logCursor') return true
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => item === right[index])
    )
  })
}

export function isBdsActive(state: BdsServerState | undefined): boolean {
  return (
    state === 'installing' || state === 'starting' || state === 'running' || state === 'stopping'
  )
}

/**
 * Desktop Bedrock Dedicated Server test runtime for the open native project:
 * polls status and console output. Development builds publish into the server
 * as the `server` target, so testing feels like building into com.mojang.
 */
export function useBdsServer(options: {
  project: Accessor<OpenedProject | null>
  native: Accessor<boolean>
  toast: NotificationSink
  /** Optional startup gate: when false, polling/details wait until enabled flips true. */
  enabled?: Accessor<boolean>
  /** The build profile whose `server` section pins the server's edition and version. */
  profile?: Accessor<string>
}) {
  const status = createSignal<BdsStatus | null>(null)
  /** The project `status` describes; another project's status is stale until polled. */
  const statusPath = createSignal<string | null>(null)
  const settings = createSignal<BdsSettings | null>(null)
  const versions = createSignal<BdsVersions | null>(null)
  const log = createSignal<readonly BdsLogEntry[]>([])
  const pending = createSignal<string | null>(null)
  const error = createSignal<string | null>(null)
  let cursor = 0
  let generation = 0
  let pollGeneration = 0
  let versionsGeneration = 0
  let settingsRevision = 0
  const settingsWrites = new SerialQueue()
  // A settings section can reopen while its last submitted edit is still in flight.
  const pendingEdits = new Map<string, { next: BdsSettings }>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const trackedProjectPath = () => {
    const project = options.project()
    return project && project.origin === 'native' && options.native() ? project.locationKey : null
  }
  const projectPath = () => untrack(trackedProjectPath)
  const client = async () => (await import('@salplabs/ide-runtime/desktop')).nativeBdsServer

  function appendLines(lines: { seq: number; text: string }[]) {
    if (!lines.length) return
    const previous = log[0]()
    const next = previous.slice(Math.max(0, previous.length + lines.length - LOG_LIMIT))
    for (const { seq, text } of lines.slice(-LOG_LIMIT))
      next.push(Object.freeze({ seq, text, level: bdsLogLevel(text) }))
    log[1](next)
  }

  async function poll(current: number, polling = pollGeneration) {
    const path = projectPath()
    if (!path || current !== generation || polling !== pollGeneration) return
    let nextState = untrack(() => status[0]()?.state)
    try {
      const server = await client()
      const [nextStatus, logs] = await Promise.all([server.status(path), server.logs(path, cursor)])
      if (current !== generation || polling !== pollGeneration) return
      nextState = nextStatus.state
      cursor = logs.cursor
      appendLines(logs.lines)
      // Unchanged polls keep the published object, so views and tabs do not
      // re-render (and restart spinners) several times a second.
      if (!sameStatus(status[0](), nextStatus)) status[1](nextStatus)
      statusPath[1](path)
    } catch (cause) {
      if (current === generation && polling === pollGeneration)
        error[1](hostErrorFromUnknown(cause).message)
    }
    if (current !== generation || polling !== pollGeneration) return
    timer = setTimeout(
      () => void poll(current, polling),
      isBdsActive(nextState) ? ACTIVE_POLL_MS : IDLE_POLL_MS
    )
  }

  function restartPolling() {
    pollGeneration++
    if (timer) clearTimeout(timer)
    timer = undefined
    void poll(generation)
  }

  async function run<T>(
    label: string,
    action: (server: Awaited<ReturnType<typeof client>>, path: string) => Promise<T>,
    queue?: SerialQueue
  ): Promise<T | undefined> {
    const path = projectPath()
    if (!path) return undefined
    const current = generation
    pending[1](label)
    error[1](null)
    try {
      const invoke = async () => action(await client(), path)
      const result = await (queue ? queue.enqueue(invoke) : invoke())
      if (current !== generation) return undefined
      restartPolling()
      return result
    } catch (cause) {
      const message = hostErrorFromUnknown(cause).message
      if (current === generation) {
        error[1](message)
        options.toast.add({
          title: `Could not ${label.toLowerCase()}`,
          description: message,
          color: 'error'
        })
      }
      return undefined
    } finally {
      if (current === generation && !queue?.pending) pending[1](null)
    }
  }

  async function refreshDetails() {
    const path = projectPath()
    if (!path || pendingEdits.has(path)) return
    const current = generation
    const revision = settingsRevision
    try {
      const server = await client()
      const nextSettings = await server.settings(path)
      if (current !== generation || revision !== settingsRevision) return
      settings[1](nextSettings)
      void loadVersions(nextSettings.edition)
    } catch (cause) {
      if (current === generation) error[1](hostErrorFromUnknown(cause).message)
    }
  }

  async function loadVersions(edition: MinecraftEdition) {
    const current = generation
    const request = ++versionsGeneration
    try {
      const result = await (await client()).versions(edition)
      if (current === generation && request === versionsGeneration) versions[1](result)
    } catch (cause) {
      if (current === generation && request === versionsGeneration)
        versions[1]({ edition, installed: [], error: hostErrorFromUnknown(cause).message })
    }
  }

  const isEnabled = () => (options.enabled ? options.enabled() : true)
  let pollingStartedForGeneration = -1

  createEffect(
    () => isEnabled(),
    enabled => {
      if (enabled && projectPath() && pollingStartedForGeneration !== generation) {
        pollingStartedForGeneration = generation
        void poll(generation)
        void refreshDetails()
      }
    },
    { defer: true }
  )
  createEffect(trackedProjectPath, path => {
    generation++
    if (timer) clearTimeout(timer)
    timer = undefined
    cursor = 0
    status[1](null)
    statusPath[1](null)
    settings[1](path ? (pendingEdits.get(path)?.next ?? null) : null)
    versions[1](null)
    log[1]([])
    error[1](null)
    pending[1](null)
    if (projectPath() && untrack(isEnabled)) {
      pollingStartedForGeneration = generation
      void poll(generation)
      void refreshDetails()
    }
  })
  onCleanup(() => {
    generation++
    pendingEdits.clear()
    if (timer) clearTimeout(timer)
  })

  return {
    status,
    statusPath: statusPath[0],
    settings,
    versions,
    log,
    pending,
    error,
    available: () => trackedProjectPath() !== null,
    running: () => status[0]()?.state === 'running',
    active: () => isBdsActive(status[0]()?.state),
    eulaAccepted: () => status[0]()?.eulaAccepted ?? false,
    acceptEula: () => run('Accept the Minecraft EULA', (server, path) => server.acceptEula(path)),
    start: () => run('Start the server', (server, path) => server.start(path, options.profile?.())),
    stop: () => run('Stop the server', (server, path) => server.stop(path)),
    restart: () =>
      run('Restart the server', (server, path) => server.restart(path, options.profile?.())),
    command: (text: string) =>
      run('Send the command', (server, path) => server.command(path, text)),
    clearLog: () => log[1]([]),
    refreshDetails,
    loadVersions,
    updateSettings: async (next: BdsSettings) => {
      const path = projectPath()
      if (!path) return
      const edit = { next }
      pendingEdits.set(path, edit)
      settingsRevision++
      settings[1](next)
      const saved = await run(
        'Save server options',
        (server, path) => server.updateSettings(path, next),
        settingsWrites
      )
      if (pendingEdits.get(path) !== edit) return saved
      pendingEdits.delete(path)
      if (projectPath() === path) {
        if (saved) {
          settings[1](saved)
          if (saved.edition !== versions[0]()?.edition) void loadVersions(saved.edition)
        }
        void refreshDetails()
      }
      return saved
    },
    /**
     * Builds publish into the server as the `server` target and the service
     * reloads or restarts it; poll soon so the console shows the result.
     */
    afterBuild: () => {
      if (projectPath() && status[0]()?.state === 'running') restartPolling()
    }
  }
}

export type BdsServerController = ReturnType<typeof useBdsServer>

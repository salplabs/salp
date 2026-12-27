import {
  Accessor,
  onCleanup,
  untrack,
  runWithOwner,
  createEffect,
  createMemo,
  createSignal
} from '@solidjs/signals'

import type { Diagnostic as LspDiagnostic } from 'vscode-languageserver-protocol'
import type { IdeLspWorkspace, LspWorkDoneProgress } from '~/workbench/lsp/ideLspWorkspace'
import type { LSPClient } from '@salpland/codemirror-lsp'
import {
  openLanguageServer,
  type LanguageServerConnection,
  type OpenedProject
} from '@salpland/ide-runtime/browser'
import { isLspScratchUri } from '~/workbench/lsp/lspScratch'
import { assertPhase, createGenerationGate, phaseAllows } from '@salpland/task-queue'
import { STARTUP_MARKS, markStartup } from '~/utils/startupMarks'
import { isProjectTypesPath } from '@salpland/ide-runtime/protocol'
import { parseVanillaResourcePath } from '@salpland/ide-runtime/vanilla-resource'
import { readVanillaFile } from '~/shared/vanillaSource'
import { releaseFor } from '~/shared/preview/layeredFiles'

/**
 * Explicit LSP connection lifecycle. Index readiness nests under `ready`.
 * Async connect/recover work is scoped by {@link createGenerationGate}.
 */
type LanguageConnectionPhase = 'idle' | 'connecting' | 'ready' | 'error' | 'recovering'

type LanguageIndexPhase = 'pending' | 'ready' | 'failed'

type LanguageIndexState = {
  phase: LanguageIndexPhase
  failure: string | null
}

/** Public status for UI; recovering surfaces as its own phase. */
export type LanguageServiceStatus = LanguageConnectionPhase

function transitionConnection(
  current: LanguageConnectionPhase,
  next: LanguageConnectionPhase,
  event: string
): LanguageConnectionPhase {
  switch (next) {
    case 'connecting':
      assertPhase(current, ['idle', 'connecting', 'ready', 'error', 'recovering'] as const, event)
      break
    case 'recovering':
      assertPhase(current, ['ready', 'connecting', 'recovering', 'error'] as const, event)
      break
    case 'ready':
      assertPhase(current, ['connecting', 'recovering'] as const, event)
      break
    case 'error':
      assertPhase(current, ['connecting', 'recovering', 'ready', 'idle', 'error'] as const, event)
      break
    case 'idle':
      assertPhase(current, ['idle', 'connecting', 'ready', 'error', 'recovering'] as const, event)
      break
  }
  return next
}

function connectionIsBusy(phase: LanguageConnectionPhase): boolean {
  return phaseAllows(phase, ['connecting', 'recovering'] as const)
}

export type LanguageServiceLogLevel = 'info' | 'warning' | 'error'

/** Frozen when logged, so every snapshot can share it. */
export type LanguageServiceLogEntry = {
  readonly id: number
  readonly time: number
  readonly level: LanguageServiceLogLevel
  readonly message: string
}

/** Initial project scan, while the server reports it. */
export type LanguageServiceIndexing = {
  /** 0–100, or null before the file count is known. */
  percentage: number | null
  message: string | null
  /** Replaces the default "Indexing" label, e.g. while an extension compiles. */
  label?: string
}

/** Work-done progress token the server uses for the initial scan. */
const INDEXING_PROGRESS_TOKEN = 'salp/indexing'
/** Work-done progress token for compiling an extension the first time. */
const EXTENSION_PROGRESS_TOKEN = 'salp/extensions'
/** Coalesce diagnostics published during a workspace sweep into one update. */
const PROBLEMS_FLUSH_MS = 50

/** Automatic reconnects before the service stops and waits for a manual restart. */
export const LANGUAGE_SERVICE_MAX_RECOVERY_ATTEMPTS = 5
/** A connection that stays up this long starts a fresh recovery budget. */
const RECOVERY_HEALTHY_RESET_MS = 30_000
const LOG_LIMIT = 500

export type LanguageOperationOwner = {
  project: OpenedProject
  isCurrent(): boolean
}

export type UseLanguageServiceOptions = {
  project: Accessor<OpenedProject | null>
  currentProject?: () => OpenedProject | null
  subscribeProjectChange?: (
    listener: (previous: OpenedProject | null, next: OpenedProject | null) => void
  ) => () => void
  loadFile: (
    path: string,
    owner: LanguageOperationOwner
  ) => Promise<{ path: string; content: string } | null>
  displayFile: (
    path: string,
    content: string | undefined,
    owner: LanguageOperationOwner
  ) => Promise<void> | void
  /** Open a documentation-link target through the shell's file openers. */
  openLocation?: (
    path: string,
    position: { line: number; character: number } | undefined,
    owner: LanguageOperationOwner
  ) => Promise<unknown> | void
  /** `base` is the text the edit was made to, with `\n` line endings. */
  applyFileUpdate: (
    path: string,
    content: string,
    base: string,
    owner: LanguageOperationOwner
  ) => Promise<void> | void
  renameFile?: (
    oldPath: string,
    newPath: string,
    content: string | undefined,
    owner: LanguageOperationOwner
  ) => Promise<boolean> | boolean
  createFile?: (
    path: string,
    options: { overwrite?: boolean; ignoreIfExists?: boolean } | undefined,
    owner: LanguageOperationOwner
  ) => Promise<boolean | 'ignored'> | boolean | 'ignored'
  deleteFile?: (
    path: string,
    options: { recursive?: boolean; ignoreIfNotExists?: boolean } | undefined,
    owner: LanguageOperationOwner
  ) => Promise<boolean> | boolean
  /** Resolve a web directory handle for the active project when available. */
  resolveDirectoryHandle?: (project: OpenedProject) => Promise<FileSystemDirectoryHandle | null>
}

/**
 * Connects Salp LSP after project activation and tears it down on dispose/switch.
 */
export function useLanguageService(options: UseLanguageServiceOptions) {
  const currentProject = () =>
    options.currentProject ? options.currentProject() : untrack(options.project)

  const status = createSignal<LanguageServiceStatus>('idle')
  const error = createSignal<string | null>(null)
  const connection = createSignal<LanguageServerConnection | null>(null)
  const client = createSignal<LSPClient | null>(null)
  const workspace = createSignal<IdeLspWorkspace | null>(null)
  /** Revision of the Rust project index visible to preview consumers. */
  let indexVersion = 0
  /** Single owner for index readiness; ready/failure signals are projections. */
  let indexState: LanguageIndexState = { phase: 'pending', failure: null }
  const indexRevision = createSignal(0)
  /** Changes when the index takes in a finished build, without an edit. */
  const builtRevision = createSignal(0)
  const indexReady = createSignal(false)
  const diagnosticsSettled = createSignal(false)
  const indexFailure = createSignal<string | null>(null)
  const indexDisconnected = createSignal(false)
  const indexError = createMemo(() => {
    if (indexReady[0]()) return null
    if (indexFailure[0]()) return indexFailure[0]()
    if (status[0]() === 'idle' && indexDisconnected[0]()) return 'Language service is disconnected.'
    if (status[0]() === 'error') return error[0]() ?? 'Language service is unavailable.'
    // A reconnect has detached the failed transport. Local editors remain
    // usable, but linked seeds must stop waiting until recovery succeeds.
    return connectionIsBusy(status[0]()) ? error[0]() : null
  })
  function setIndex(next: LanguageIndexState) {
    indexState = next
    indexReady[1](() => next.phase === 'ready')
    indexFailure[1](() => next.failure)
  }
  /** The server's initial project scan, or null when it is not running. */
  const indexing = createSignal<LanguageServiceIndexing | null>(null)
  /**
   * Latest diagnostics per project path, for open and closed files. Paths
   * without diagnostics are absent.
   */
  const problems = createSignal<ReadonlyMap<string, readonly LspDiagnostic[]>>(new Map())
  const pendingProblems = new Map<string, readonly LspDiagnostic[]>()
  let problemsTimer: ReturnType<typeof setTimeout> | null = null
  /** Lifecycle events and server log messages for the current IDE session. */
  const log = createSignal<readonly LanguageServiceLogEntry[]>([])
  let nextLogId = 0
  let connectedAt: number | null = null
  /** Generation gate so stale async connects are discarded. */
  const connectGate = createGenerationGate()
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null
  let recoveryAttempt = 0
  // Own resources as soon as they open, including while initialize is pending.
  // Reactive editor state is published only after the handshake succeeds.
  let ownedConnection: LanguageServerConnection | null = null
  let ownedClient: LSPClient | null = null
  type ReadyConnection = {
    connection: LanguageServerConnection
    client: LSPClient
    workspace: IdeLspWorkspace
  }
  let currentReady: ReadyConnection | null = null
  let pendingReady: ReturnType<typeof Promise.withResolvers<ReadyConnection>> | null = null
  let problemSnapshot: ReadonlyMap<string, readonly LspDiagnostic[]> = new Map()
  let logSnapshot: readonly LanguageServiceLogEntry[] = []
  let indexingSnapshot: LanguageServiceIndexing | null = null
  const releases = new Set<Promise<void>>()
  const openings = new Set<Promise<LanguageServerConnection | null>>()

  function setPhase(next: LanguageConnectionPhase, event: string) {
    const phase = transitionConnection(status[0](), next, event)
    status[1](() => phase)
  }

  function appendLog(level: LanguageServiceLogLevel, message: string) {
    const entry = Object.freeze({ id: ++nextLogId, time: Date.now(), level, message })
    const next =
      logSnapshot.length >= LOG_LIMIT ? logSnapshot.slice(1 - LOG_LIMIT) : logSnapshot.slice()
    next.push(entry)
    logSnapshot = next
    log[1](next)
  }

  function clearLog() {
    logSnapshot = []
    log[1]([])
  }

  function flushProblems() {
    problemsTimer = null
    if (!pendingProblems.size) return
    const next = new Map(problemSnapshot)
    for (const [path, diagnostics] of pendingProblems) {
      if (diagnostics.length) next.set(path, diagnostics)
      else next.delete(path)
    }
    pendingProblems.clear()
    problemSnapshot = next
    problems[1](next)
  }

  function recordProblems(path: string, diagnostics: readonly LspDiagnostic[]) {
    pendingProblems.set(path, diagnostics)
    if (problemsTimer === null) problemsTimer = setTimeout(flushProblems, PROBLEMS_FLUSH_MS)
  }

  function resetServerState() {
    if (problemsTimer !== null) clearTimeout(problemsTimer)
    problemsTimer = null
    pendingProblems.clear()
    problemSnapshot = new Map()
    problems[1](problemSnapshot)
    indexingSnapshot = null
    indexing[1](() => null)
    diagnosticsSettled[1](() => false)
    setIndex({ phase: 'pending', failure: null })
  }

  /** An extension's guest compiling on first use, shown like indexing. */
  function recordCompile(value: LspWorkDoneProgress) {
    if (value.kind === 'end') {
      indexing[1](indexingSnapshot)
      return
    }
    if (value.kind === 'begin' && value.title) appendLog('info', `${value.title}…`)
    indexing[1]({
      percentage: null,
      message: value.message ?? null,
      label: value.title ? `${value.title}…` : 'Compiling extension…'
    })
  }

  function recordProgress(value: LspWorkDoneProgress) {
    if (value.kind === 'end') {
      indexingSnapshot = null
      indexing[1](null)
      appendLog('info', value.message ?? 'Indexing stopped.')
      return
    }
    if (value.kind === 'begin') appendLog('info', `${value.title ?? 'Indexing project'}…`)
    indexingSnapshot = {
      percentage:
        typeof value.percentage === 'number'
          ? Math.max(0, Math.min(100, Math.round(value.percentage)))
          : (indexingSnapshot?.percentage ?? null),
      message: value.message ?? indexingSnapshot?.message ?? null
    }
    indexing[1](indexingSnapshot)
  }

  function clearRecovery(resetAttempts = true) {
    if (recoveryTimer !== null) {
      clearTimeout(recoveryTimer)
      recoveryTimer = null
    }
    if (resetAttempts) recoveryAttempt = 0
  }

  async function disposeCurrent() {
    const previousClient = ownedClient
    const previousConnection = ownedConnection
    ownedClient = null
    ownedConnection = null
    currentReady = null
    resetServerState()
    client[1](() => null)
    workspace[1](() => null)
    connection[1](() => null)
    if (previousClient || previousConnection) {
      const release = (async () => {
        const failures: unknown[] = []
        try {
          previousClient?.disconnect()
        } catch (cause) {
          failures.push(cause)
        }
        try {
          await previousConnection?.dispose()
        } catch (cause) {
          failures.push(cause)
        }
        if (failures.length === 1) throw failures[0]
        if (failures.length)
          throw new AggregateError(failures, 'Language client and host disposal failed')
      })()
      releases.add(release)
    }
    const current = [...releases]
    const currentOpenings = [...openings]
    const results = await Promise.allSettled([...current, ...currentOpenings])
    for (const release of current) releases.delete(release)
    for (const opening of currentOpenings) openings.delete(opening)
    const failures = results.flatMap(result =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Language service disposal failed')
  }

  function scheduleRecovery(project: OpenedProject, generation: number, cause: unknown) {
    if (
      !connectGate.isCurrent(generation) ||
      currentProject()?.id !== project.id ||
      recoveryTimer !== null
    ) {
      return
    }
    const detail = cause instanceof Error ? cause.message : String(cause)
    // Linked-asset readers waiting on this handshake belong to the failed
    // connection. Retire their gate even if host disposal prevents a reconnect.
    pendingReady?.reject(new Error(`Language server connection failed: ${detail}`))
    pendingReady = null
    // A connection that stayed healthy for a while earns a fresh budget; one
    // that fails right after each handshake must not reconnect forever.
    if (connectedAt !== null && Date.now() - connectedAt >= RECOVERY_HEALTHY_RESET_MS) {
      recoveryAttempt = 0
    }
    connectedAt = null
    const recoveryGeneration = connectGate.bump()
    if (recoveryAttempt >= LANGUAGE_SERVICE_MAX_RECOVERY_ATTEMPTS) {
      setPhase('error', 'recovery-exhausted')
      error[1](
        () => `Language server stopped after ${recoveryAttempt} reconnect attempts (${detail}).`
      )
      appendLog('error', `${error[0]()} Restart it from the status bar.`)
      void disposeCurrent().catch(cause => {
        appendLog(
          'error',
          `Disposal failed: ${cause instanceof Error ? cause.message : String(cause)}`
        )
      })
      return
    }
    setPhase('recovering', 'begin-recover')
    error[1](() => `Language server stopped responding (${detail}). Reconnecting…`)
    // Detach the failed client immediately. Leaving it attached during the
    // reconnect backoff lets viewport features keep issuing requests to an
    // already-evicted native session and produces a cascade of timeouts.
    void disposeCurrent().catch(cause => {
      if (!connectGate.isCurrent(recoveryGeneration)) return
      clearRecovery(false)
      connectGate.bump()
      setPhase('error', 'recovery-dispose-failed')
      error[1](() => (cause instanceof Error ? cause.message : String(cause)))
    })
    const delay = Math.min(250 * 2 ** recoveryAttempt, 4_000)
    recoveryAttempt += 1
    appendLog(
      'warning',
      `Connection failed: ${detail}. Reconnect ${recoveryAttempt}/${LANGUAGE_SERVICE_MAX_RECOVERY_ATTEMPTS} in ${delay} ms.`
    )
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null
      if (!connectGate.isCurrent(recoveryGeneration) || currentProject()?.id !== project.id) return
      void reconnect(project)
    }, delay)
  }

  async function disconnect() {
    pendingReady?.reject(new Error('Language service is disconnected.'))
    pendingReady = null
    indexDisconnected[1](() => true)
    clearRecovery()
    connectedAt = null
    const generation = connectGate.bump()
    setPhase('idle', 'disconnect')
    error[1](() => null)
    try {
      await disposeCurrent()
    } catch (cause) {
      if (connectGate.isCurrent(generation)) {
        setPhase('error', 'disconnect-failed')
        error[1](() => (cause instanceof Error ? cause.message : String(cause)))
      }
      throw cause
    }
  }

  /** Internal connect path; bindProject and reconnect choose the mode. */
  async function openConnection(project: OpenedProject, mode: 'connect' | 'recover') {
    const recovering = mode === 'recover'
    pendingReady?.reject(new Error('Workspace operation is stale'))
    const readyGate = Promise.withResolvers<ReadyConnection>()
    void readyGate.promise.catch(() => undefined)
    pendingReady = readyGate
    indexDisconnected[1](() => false)
    if (!recovering) clearRecovery()
    const generation = connectGate.bump()
    setPhase(recovering ? 'recovering' : 'connecting', recovering ? 'recover-connect' : 'connect')
    error[1](() => null)
    connectedAt = null
    const started = Date.now()
    appendLog(
      'info',
      recovering ? 'Reconnecting to the language server…' : 'Connecting to the language server…'
    )
    try {
      await disposeCurrent()
      if (!connectGate.isCurrent(generation)) return
      const directoryHandle = options.resolveDirectoryHandle
        ? await options.resolveDirectoryHandle(project)
        : undefined
      if (!connectGate.isCurrent(generation)) {
        return
      }
      // Load the client module in parallel with the handshake. The opening owns
      // the connection until both settle, so a stale generation or a failed
      // import disposes it here and disposeCurrent() can wait on it.
      const lspWorkspaceMod = import('~/workbench/lsp/ideLspWorkspace')
      const opening = openLanguageServer({
        projectId: project.id,
        projectPath: project.origin === 'native' ? project.locationKey : undefined,
        directoryHandle: directoryHandle ?? undefined,
        onConnectionError: cause => scheduleRecovery(project, generation, cause)
      }).then(async lsp => {
        try {
          await lspWorkspaceMod
        } catch (cause) {
          await lsp.dispose()
          throw cause
        }
        if (!connectGate.isCurrent(generation)) {
          await lsp.dispose()
          return null
        }
        return lsp
      })
      openings.add(opening)
      let lsp: LanguageServerConnection | null
      try {
        lsp = await opening
      } finally {
        openings.delete(opening)
      }
      if (!lsp) return
      const { createIdeLspClient } = await lspWorkspaceMod
      if (!connectGate.isCurrent(generation)) {
        await lsp.dispose()
        return
      }
      ownedConnection = lsp

      // Do not wait for the workspace seed here: the editor connects as soon
      // as the protocol handshake completes so bundled-schema completions and
      // diagnostics work during indexing. Project-derived completions appear
      // once the background seed lands (the server tolerates an empty index).
      const owner: LanguageOperationOwner = {
        project,
        isCurrent: () =>
          currentProject() === project &&
          connectGate.isCurrent(generation) &&
          ownedConnection === lsp
      }
      const created = createIdeLspClient({
        rootUri: lsp.rootUri,
        transport: lsp,
        layeredDefinitions: async (path, position) => {
          // A vanilla path's own release, else the selected one; without an
          // installed release the session's own answer stands.
          const vanilla = owner.isCurrent() ? await releaseFor(path) : null
          if (!vanilla || !owner.isCurrent()) return []
          const result = await lsp.query({ type: 'definitions', path, position, vanilla })
          return owner.isCurrent() && result.type === 'definitions' ? result.locations : []
        },
        toFileUri: path => lsp.toFileUri(path),
        toProjectPath: uri => lsp.toProjectPath(uri),
        loadFile: async path => {
          if (!owner.isCurrent()) return null
          const vanilla = parseVanillaResourcePath(path)
          if (vanilla) {
            const bytes = await readVanillaFile(vanilla.version, vanilla.path)
            return owner.isCurrent() ? { path, content: new TextDecoder().decode(bytes) } : null
          }
          if (isProjectTypesPath(path)) {
            const result = await lsp.query({ type: 'typeScriptSource', path })
            return owner.isCurrent() && result.type === 'typeScriptSource' && result.source !== null
              ? { path, content: result.source }
              : null
          }
          const result = await options.loadFile(path, owner)
          return owner.isCurrent() ? result : null
        },
        displayFile: (path, content) => {
          if (!owner.isCurrent()) return
          if (parseVanillaResourcePath(path) && options.openLocation)
            return options.openLocation(path, undefined, owner) as Promise<void>
          return options.displayFile(path, content, owner)
        },
        openLocation:
          options.openLocation &&
          ((path, position) => {
            if (owner.isCurrent()) return options.openLocation!(path, position, owner)
          }),
        applyFileUpdate: (path, content, base) => {
          if (owner.isCurrent()) return options.applyFileUpdate(path, content, base, owner)
        },
        renameFile:
          options.renameFile &&
          (async (oldPath, newPath, content) => {
            if (!owner.isCurrent()) return false
            const applied = await options.renameFile!(oldPath, newPath, content, owner)
            return owner.isCurrent() && applied
          }),
        createFile:
          options.createFile &&
          (async (path, input) => {
            if (!owner.isCurrent()) return false
            const applied = await options.createFile!(path, input, owner)
            return owner.isCurrent() && applied
          }),
        deleteFile:
          options.deleteFile &&
          (async (path, input) => {
            if (!owner.isCurrent()) return false
            const applied = await options.deleteFile!(path, input, owner)
            return owner.isCurrent() && applied
          }),
        workspaceDiagnostics: true,
        onServerLog: (level, message) => appendLog(level, message),
        onDiagnostics: (uri, diagnostics) => {
          if (!connectGate.isCurrent(generation) || isLspScratchUri(uri)) return
          recordProblems(lsp.toProjectPath(uri) ?? uri, diagnostics)
        },
        onProgress: (token, value) => {
          if (!connectGate.isCurrent(generation)) return
          if (token === INDEXING_PROGRESS_TOKEN) recordProgress(value)
          else if (token === EXTENSION_PROGRESS_TOKEN) recordCompile(value)
        },
        onBuilt: () => {
          if (connectGate.isCurrent(generation)) builtRevision[1](previous => previous + 1)
        }
      })
      ownedClient = created.client

      await created.client.initializing
      if (!connectGate.isCurrent(generation)) {
        return
      }

      currentReady = { connection: lsp, client: created.client, workspace: created.workspace }
      readyGate.resolve(currentReady)
      connection[1](() => lsp)
      client[1](() => created.client)
      workspace[1](() => created.workspace)
      setPhase('ready', 'handshake-complete')
      markStartup(STARTUP_MARKS.lspReady)
      error[1](() => null)
      connectedAt = Date.now()
      appendLog('info', `Connected in ${connectedAt - started} ms.`)
      void lsp.ready.then(
        () => {
          if (!connectGate.isCurrent(generation)) return
          setIndex({ phase: 'ready', failure: null })
          indexRevision[1](++indexVersion)
          appendLog('info', `Project indexed in ${Date.now() - started} ms.`)
          void lsp
            .waitForDiagnostics()
            .then(() => {
              if (!connectGate.isCurrent(generation)) return
              if (problemsTimer !== null) {
                clearTimeout(problemsTimer)
                problemsTimer = null
              }
              flushProblems()
              diagnosticsSettled[1](() => true)
              markStartup(STARTUP_MARKS.diagnosticsSettled)
            })
            .catch(() => undefined)
        },
        cause => {
          if (connectGate.isCurrent(generation)) {
            const message = `Project indexing failed: ${cause instanceof Error ? cause.message : String(cause)}`
            setIndex({ phase: 'failed', failure: message })
            appendLog('error', message)
          }
        }
      )
    } catch (err) {
      if (!connectGate.isCurrent(generation)) {
        return
      }
      readyGate.reject(err)
      // Editing remains available without LSP.
      let failure = err
      try {
        await disposeCurrent()
      } catch (cause) {
        failure = new AggregateError(
          [err, cause],
          'Language service connection and disposal failed',
          { cause: err }
        )
      }
      if (!connectGate.isCurrent(generation)) return
      if (recovering) {
        scheduleRecovery(project, generation, failure)
      } else {
        const message = failure instanceof Error ? failure.message : String(failure)
        error[1](message)
        setPhase('error', 'connect-failed')
        appendLog('error', `Connection failed: ${message}`)
      }
    }
  }

  async function bindProject(project: OpenedProject) {
    await openConnection(project, 'connect')
  }

  async function reconnect(project?: OpenedProject) {
    const target = project ?? currentProject()
    if (!target) return
    await openConnection(target, 'recover')
  }

  const applyProject = (next: OpenedProject | null) => {
    if (next) void bindProject(next)
    else void disconnect().catch(() => undefined)
  }
  const stopProject = options.subscribeProjectChange?.((_previous, next) => applyProject(next))
  const initialProject = currentProject()
  runWithOwner(null, () => applyProject(initialProject))
  createEffect(
    options.project,
    (next, previous) => {
      if (next === previous || (stopProject && previous !== undefined)) return
      applyProject(next)
    },
    { defer: true }
  )
  onCleanup(() => {
    stopProject?.()
    void disconnect().catch(() => undefined)
  })

  /** Reconnect on user request with a fresh recovery budget. */
  async function restart() {
    const project = currentProject()
    if (!project) return
    appendLog('info', 'Restart requested.')
    clearRecovery()
    await bindProject(project)
  }

  /** Plain-text summary for bug reports. */
  function diagnosticsReport(): string {
    const project = currentProject()
    const lines = [
      'Salp language service report',
      `Generated: ${new Date().toISOString()}`,
      `Status: ${status[0]()}`,
      `Error: ${error[0]() ?? 'none'}`,
      `Project: ${project ? `${project.origin} (${project.id})` : 'none'}`,
      `Session: ${connection[0]()?.sessionId ?? 'none'}`,
      `Reconnect attempts: ${recoveryAttempt}/${LANGUAGE_SERVICE_MAX_RECOVERY_ATTEMPTS}`,
      `Connected for: ${connectedAt === null ? 'n/a' : `${Math.round((Date.now() - connectedAt) / 1000)} s`}`,
      `User agent: ${typeof navigator === 'undefined' ? 'n/a' : navigator.userAgent}`,
      '',
      'Log:',
      ...logSnapshot
        .slice(-100)
        .map(entry => `${new Date(entry.time).toISOString()} [${entry.level}] ${entry.message}`)
    ]
    return lines.join('\n')
  }

  function toFileUri(path: string): string | null {
    return connection[0]()?.toFileUri(path) ?? null
  }

  /**
   * Required linked-asset navigation waits; local editor IO never does.
   * Resolves with the indexed connection.
   */
  async function waitForIndex(): Promise<LanguageServerConnection> {
    const project = currentProject(),
      generation = connectGate.generation
    if (!project) throw new Error('No project is open.')
    const connected =
      currentReady ??
      (await (pendingReady?.promise ??
        Promise.reject(new Error('Language service is unavailable.'))))
    if (!connected) throw new Error('Language service is unavailable.')
    await connected.connection.ready
    if (
      currentProject() !== project ||
      !connectGate.isCurrent(generation) ||
      currentReady !== connected
    )
      throw new Error('Workspace operation is stale')
    return connected.connection
  }

  /** Edit the files that name `from` by path to name `to`, before it moves there. */
  async function updateFileReferences(from: string, to: string) {
    const lsp = await waitForIndex()
    const owned = currentReady
    const features = await import('~/workbench/lsp/lspDocumentFeatures')
    if (!owned || owned.connection !== lsp || currentReady !== owned)
      throw new Error('Workspace operation is stale')
    await features.updateFileReferences(owned.client, lsp.toFileUri(from), lsp.toFileUri(to))
  }

  /** Capture both project identity and connection generation before caller IO. */
  function captureWorkspaceFileChanges() {
    const project = currentProject()
    const generation = connectGate.generation
    const lsp = currentReady?.connection
    const ownedWorkspace = currentReady?.workspace
    const isCurrent = () => currentProject() === project && connectGate.isCurrent(generation)
    const notify = async (path: string, source: string | null, revision?: number) => {
      if (!isCurrent()) return
      // An operation admitted during handshake may publish into that same
      // generation once it becomes ready, but never into a reconnect.
      const target = lsp ?? currentReady?.connection
      const targetWorkspace = lsp ? ownedWorkspace : currentReady?.workspace
      if (source === null) targetWorkspace?.dropRequestedFiles(path)
      else targetWorkspace?.updateDetachedFile(path, source)
      try {
        await target?.applyWorkspaceFileChange({ path, source, revision })
      } catch (error) {
        if (isCurrent() && currentReady?.connection === target) throw error
      }
      if (isCurrent() && currentReady?.connection === target) indexRevision[1](++indexVersion)
    }
    return Object.assign(notify, {
      async batch(changes: readonly { path: string; source: string | null; revision?: number }[]) {
        if (!isCurrent()) return
        const target = lsp ?? currentReady?.connection
        const targetWorkspace = lsp ? ownedWorkspace : currentReady?.workspace
        if (!target?.applyWorkspaceFileChanges) {
          for (const change of changes) await notify(change.path, change.source, change.revision)
          return
        }
        for (let offset = 0; offset < changes.length; offset += 128) {
          if (!isCurrent()) return
          const chunk = changes.slice(offset, offset + 128)
          for (const { path, source } of chunk) {
            if (source === null) targetWorkspace?.dropRequestedFiles(path)
            else targetWorkspace?.updateDetachedFile(path, source)
          }
          try {
            await target.applyWorkspaceFileChanges(chunk)
          } catch (error) {
            if (isCurrent() && currentReady?.connection === target) throw error
          }
          if (isCurrent() && currentReady?.connection === target) indexRevision[1](++indexVersion)
        }
      }
    })
  }

  function captureIndex() {
    const ready = currentReady,
      project = currentProject(),
      revision = indexVersion
    const indexIsReady = indexState.phase === 'ready'
    return ready && project && indexIsReady
      ? {
          connection: ready.connection,
          revision,
          isCurrent: () =>
            currentReady === ready &&
            currentProject() === project &&
            indexState.phase === 'ready' &&
            indexVersion === revision
        }
      : null
  }

  return {
    captureIndex,
    status,
    error,
    connection,
    client,
    workspace,
    indexRevision,
    builtRevision,
    indexReady,
    diagnosticsSettled,
    indexError,
    indexing,
    problems,
    log,
    clearLog,
    restart,
    diagnosticsReport,
    toFileUri,
    captureWorkspaceFileChanges,
    waitForIndex,
    updateFileReferences,
    bindProject,
    reconnect,
    disconnect
  }
}

import { onCleanup, runWithOwner, createMemo, createSignal } from '@solidjs/signals'
import type {
  LanguageServerConnection,
  OpenedProject,
  OutsideChanges
} from '@salplabs/ide-runtime/browser'
import { untilAborted } from '@salplabs/task-queue'
import { createFileChanges, type ReadyConnection } from './fileChanges'
import { createLanguageIndex } from './languageIndex'
import { createLanguageLog } from './languageLog'
import { createLanguageProblems } from './languageProblems'
import {
  clientRequests,
  type LanguageOperationOwner,
  type LanguageRequests
} from './languageRequests'
import { createServerHandle } from './serverHandle'
import type { ProjectSelection } from '~/project/projectOperation'
import { STARTUP_MARKS, markStartup } from '~/shared/startupMarks'
import { Cell } from '~/shared/cell'
import { isLspScratchUri } from './client/lspScratch'

export type LanguageServiceStatus = 'idle' | 'connecting' | 'ready' | 'error' | 'recovering'

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** Automatic reconnects before the service stops and waits for a manual restart. */
export const LANGUAGE_SERVICE_MAX_RECOVERY_ATTEMPTS = 5
/** A connection that stays up this long starts a fresh recovery budget. */
const RECOVERY_HEALTHY_RESET_MS = 30_000

/**
 * Connects Salp LSP after project activation and tears it down on dispose/switch.
 */
export function useLanguageService({ projectNow, subscribeProjectChange }: ProjectSelection) {
  let requests: LanguageRequests | undefined
  const outsideListeners = new Set<(changes: OutsideChanges) => void>()

  const [status, setStatus] = createSignal<LanguageServiceStatus>('idle')
  const [error, setError] = createSignal<string | null>(null)
  /** A connected server that computes and answers nothing meanwhile. */
  const [busy, setBusy] = createSignal(false)
  const ready = new Cell<ReadyConnection | null>(null)
  const connection = () => ready.value?.connection ?? null
  const client = () => ready.value?.client ?? null
  const log = createLanguageLog()
  const index = createLanguageIndex(log)
  const problems = createLanguageProblems()
  const server = createServerHandle()
  const [indexDisconnected, setIndexDisconnected] = createSignal(false)
  const indexError = createMemo(() => {
    if (index.ready()) return null
    if (index.failure()) return index.failure()
    if (status() === 'idle' && indexDisconnected()) return 'Language service is disconnected.'
    if (status() === 'error') return error() ?? 'Language service is unavailable.'
    // A reconnect has detached the failed transport. Local editors remain
    // usable, but linked seeds must stop waiting until recovery succeeds.
    return status() === 'recovering' || status() === 'connecting' ? error() : null
  })
  let connectedAt: number | null = null
  let lifetime = new AbortController()

  function replaceConnection() {
    lifetime.abort(new Error('Workspace operation is stale'))
    lifetime = new AbortController()
    return lifetime.signal
  }

  let recoveryTimer: ReturnType<typeof setTimeout> | null = null
  let recoveryAttempt = 0
  let pendingReady: ReturnType<typeof Promise.withResolvers<ReadyConnection>> | null = null

  function clearRecovery(resetAttempts = true) {
    if (recoveryTimer !== null) {
      clearTimeout(recoveryTimer)
      recoveryTimer = null
    }
    if (resetAttempts) recoveryAttempt = 0
  }

  /** Forgets what the server said and ends it. Fails only if that failed. */
  function closeServer(): Promise<void> {
    ready.set(null)
    setBusy(false)
    problems.clear()
    index.reset()
    return server.close()
  }

  function scheduleRecovery(project: OpenedProject, signal: AbortSignal, cause: unknown) {
    if (signal.aborted || projectNow()?.id !== project.id || recoveryTimer !== null) {
      return
    }
    const detail = messageOf(cause)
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
    const recovery = replaceConnection()
    if (recoveryAttempt >= LANGUAGE_SERVICE_MAX_RECOVERY_ATTEMPTS) {
      setStatus('error')
      const problem = `Language server stopped after ${recoveryAttempt} reconnect attempts (${detail}).`
      setError(problem)
      log.add('error', `${problem} Restart it from the status bar.`)
      void closeServer().catch(cause => {
        log.add('error', `Disposal failed: ${messageOf(cause)}`)
      })
      return
    }
    setStatus('recovering')
    setError(() => `Language server stopped responding (${detail}). Reconnecting…`)
    // Detach the failed client immediately. Leaving it attached during the
    // reconnect backoff lets viewport features keep issuing requests to an
    // already-evicted native session and produces a cascade of failures.
    void closeServer().catch(cause => {
      if (recovery.aborted) return
      clearRecovery(false)
      replaceConnection()
      setStatus('error')
      setError(() => messageOf(cause))
    })
    const delay = Math.min(250 * 2 ** recoveryAttempt, 4_000)
    recoveryAttempt += 1
    log.add(
      'warning',
      `Connection failed: ${detail}. Reconnect ${recoveryAttempt}/${LANGUAGE_SERVICE_MAX_RECOVERY_ATTEMPTS} in ${delay} ms.`
    )
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null
      if (recovery.aborted || projectNow()?.id !== project.id) return
      void openConnection(project, 'recover')
    }, delay)
  }

  async function disconnect() {
    pendingReady?.reject(new Error('Language service is disconnected.'))
    pendingReady = null
    setIndexDisconnected(() => true)
    clearRecovery()
    connectedAt = null
    const signal = replaceConnection()
    setStatus('idle')
    setError(() => null)
    try {
      await closeServer()
    } catch (cause) {
      if (!signal.aborted) {
        setStatus('error')
        setError(() => messageOf(cause))
      }
      throw cause
    }
  }

  async function openConnection(project: OpenedProject, mode: 'connect' | 'recover' = 'connect') {
    const recovering = mode === 'recover'
    pendingReady?.reject(new Error('Workspace operation is stale'))
    const readyGate = Promise.withResolvers<ReadyConnection>()
    void readyGate.promise.catch(() => undefined)
    pendingReady = readyGate
    setIndexDisconnected(() => false)
    if (!recovering) clearRecovery()
    const signal = replaceConnection()
    setStatus(recovering ? 'recovering' : 'connecting')
    setError(() => null)
    connectedAt = null
    const started = Date.now()
    log.add(
      'info',
      recovering ? 'Reconnecting to the language server…' : 'Connecting to the language server…'
    )
    try {
      // Load the client module in parallel with the handshake.
      const clientModule = import('./client/ideLanguageClient')
      void clientModule.catch(() => undefined)
      await closeServer()
      if (signal.aborted) return
      const lsp = await server.open(
        {
          signal,
          projectId: project.id,
          projectPath: project.origin === 'native' ? project.locationKey : undefined,
          directoryHandle: project.directoryHandle,
          onConnectionError: cause => scheduleRecovery(project, signal, cause),
          onOutsideChanges: changes => {
            if (signal.aborted) return
            server.clientNow()?.storedOutside(changes)
            index.changed()
            for (const listener of outsideListeners) listener(changes)
          },
          onBusy: isBusy => {
            if (!signal.aborted) setBusy(isBusy)
          }
        },
        clientModule
      )
      const { IdeLanguageClient } = await clientModule
      if (signal.aborted) return
      const answers = requests
      if (!answers) throw new Error('Nothing answers the requests of the language server.')

      // Do not wait for the workspace seed here: the editor connects as soon
      // as the protocol handshake completes so bundled-schema completions and
      // diagnostics work during indexing. Project-derived completions appear
      // once the background seed lands (the server tolerates an empty index).
      const owner: LanguageOperationOwner = {
        project,
        isCurrent: () => projectNow() === project && !signal.aborted && server.isOpen(lsp)
      }
      const created = new IdeLanguageClient({
        ...clientRequests(lsp, answers, owner),
        onServerLog: log.add,
        onDiagnostics: (uri, diagnostics) => {
          // The user has no such file: visual editors ask questions with it.
          if (!signal.aborted && !isLspScratchUri(uri))
            problems.record(lsp.toProjectPath(uri) ?? uri, diagnostics)
        },
        knownProblems: uri =>
          !signal.aborted
            ? problems.table.languageProblems(lsp.toProjectPath(uri) ?? uri)
            : undefined,
        onProgress: (token, value) => {
          if (!signal.aborted) index.recordProgress(token, value)
        },
        onBuilt: () => {
          if (!signal.aborted) index.built()
        }
      })
      server.attach(created)

      await created.connect(lsp)
      if (signal.aborted) return

      const connected = { connection: lsp, client: created }
      ready.set(connected)
      readyGate.resolve(connected)
      pendingReady = null
      setStatus('ready')
      markStartup(STARTUP_MARKS.lspReady)
      setError(() => null)
      connectedAt = Date.now()
      log.add('info', `Connected in ${connectedAt - started} ms.`)
      void lsp.ready.then(
        () => {
          if (signal.aborted) return
          index.complete()
          log.add('info', `Project indexed in ${Date.now() - started} ms.`)
          void lsp
            .waitForDiagnostics()
            .then(() => {
              if (signal.aborted) return
              problems.flush()
              index.settleDiagnostics()
              markStartup(STARTUP_MARKS.diagnosticsSettled)
            })
            .catch(() => undefined)
        },
        cause => {
          if (!signal.aborted) {
            const message = `Project indexing failed: ${messageOf(cause)}`
            index.fail(message)
            log.add('error', message)
          }
        }
      )
    } catch (err) {
      if (signal.aborted) return
      readyGate.reject(err)
      // Editing remains available without LSP.
      let failure = err
      try {
        await closeServer()
      } catch (cause) {
        failure = new AggregateError(
          [err, cause],
          'Language service connection and disposal failed',
          { cause: err }
        )
      }
      if (signal.aborted) return
      if (recovering) {
        scheduleRecovery(project, signal, failure)
      } else {
        const message = messageOf(failure)
        setError(message)
        setStatus('error')
        log.add('error', `Connection failed: ${message}`)
      }
    }
  }

  const applyProject = (next: OpenedProject | null) => {
    if (next) void openConnection(next)
    else void disconnect().catch(() => undefined)
  }
  onCleanup(subscribeProjectChange((_previous, next) => applyProject(next)))
  const initialProject = projectNow()
  runWithOwner(null, () => applyProject(initialProject))
  onCleanup(() => void disconnect().catch(() => undefined))

  /** Reconnect on user request with a fresh recovery budget. */
  async function restart() {
    const project = projectNow()
    if (!project) return
    log.add('info', 'Restart requested.')
    await openConnection(project)
  }

  /** Plain-text summary for bug reports. */
  function diagnosticsReport(): string {
    const project = projectNow()
    const lines = [
      'Salp language service report',
      `Generated: ${new Date().toISOString()}`,
      `Status: ${status()}`,
      `Error: ${error() ?? 'none'}`,
      `Project: ${project ? `${project.origin} (${project.id})` : 'none'}`,
      `Session: ${connection()?.sessionId ?? 'none'}`,
      `Reconnect attempts: ${recoveryAttempt}/${LANGUAGE_SERVICE_MAX_RECOVERY_ATTEMPTS}`,
      `Connected for: ${connectedAt === null ? 'n/a' : `${Math.round((Date.now() - connectedAt) / 1000)} s`}`,
      `User agent: ${typeof navigator === 'undefined' ? 'n/a' : navigator.userAgent}`,
      '',
      'Log:',
      ...log.lines(100)
    ]
    return lines.join('\n')
  }

  function toFileUri(path: string): string | null {
    return connection()?.toFileUri(path) ?? null
  }

  /**
   * Required linked-asset navigation waits; local editor IO never does.
   * Resolves with the indexed connection.
   */
  async function waitForIndex(): Promise<LanguageServerConnection> {
    const project = projectNow(),
      { signal } = lifetime
    if (!project) throw new Error('No project is open.')
    const connected = ready.now ?? (await pendingReady?.promise)
    if (!connected) throw new Error('Language service is unavailable.')
    await untilAborted(connected.connection.ready, signal)
    if (projectNow() !== project || signal.aborted || ready.now !== connected)
      throw new Error('Workspace operation is stale')
    return connected.connection
  }

  /** Find what names `from` by path, before it moves. Returns what makes that name `to`. */
  async function updateFileReferences(from: string, to: string) {
    const lsp = await waitForIndex()
    const owned = ready.now
    if (!owned || owned.connection !== lsp) throw new Error('Workspace operation is stale')
    return owned.client.edits.updateFileReferences(lsp.toFileUri(from), lsp.toFileUri(to))
  }

  const captureWorkspaceFileChanges = createFileChanges({
    projectNow,
    signal: () => lifetime.signal,
    readyNow: () => ready.now,
    index
  })

  function captureIndex() {
    const captured = ready.now,
      project = projectNow(),
      revision = index.revisionNow()
    return captured && project && index.isReadyNow()
      ? {
          connection: captured.connection,
          revision,
          isCurrent: () =>
            ready.now === captured &&
            projectNow() === project &&
            index.isReadyNow() &&
            index.revisionNow() === revision
        }
      : null
  }

  return {
    /** Sets what answers requests. Call this before a project opens. */
    answerRequests(answers: LanguageRequests) {
      requests = answers
    },
    /** Calls `listener` after other programs changed project files and the index knows. */
    onOutsideChanges(listener: (changes: OutsideChanges) => void) {
      outsideListeners.add(listener)
      return () => void outsideListeners.delete(listener)
    },
    captureIndex,
    status,
    error,
    busy,
    connection,
    client,
    indexRevision: index.revision,
    builtRevision: index.builtRevision,
    indexReady: index.ready,
    diagnosticsSettled: index.diagnosticsSettled,
    indexError,
    indexing: index.indexing,
    problemTable: problems.table,
    problemRevision: problems.revision,
    log: log.entries,
    clearLog: log.clear,
    restart,
    diagnosticsReport,
    toFileUri,
    captureWorkspaceFileChanges,
    waitForIndex,
    updateFileReferences,
    bindProject: (project: OpenedProject) => openConnection(project),
    disconnect
  }
}

import { onCleanup, runWithOwner, createMemo, createSignal } from '@solidjs/signals'
import type {
  LanguageServerConnection,
  OpenedProject,
  OutsideChanges
} from '@salplabs/ide-runtime/browser'
import { assertPhase, createGenerationGate, phaseAllows } from '@salplabs/task-queue'
import { createFileChanges, type ReadyConnection } from '~/language/fileChanges'
import { createLanguageIndex } from '~/language/languageIndex'
import { createLanguageLog } from '~/language/languageLog'
import { createLanguageProblems } from '~/language/languageProblems'
import {
  clientRequests,
  type LanguageOperationOwner,
  type LanguageRequests
} from '~/language/languageRequests'
import { createServerHandle } from '~/language/serverHandle'
import type { ProjectSelection } from '~/utils/projectOperation'
import { STARTUP_MARKS, markStartup } from '~/utils/startupMarks'
import type { IdeLanguageClient } from '~/workbench/lsp/ideLanguageClient'
import { isLspScratchUri } from '~/workbench/lsp/lspScratch'

/**
 * Explicit LSP connection lifecycle. Index readiness nests under `ready`.
 * Async connect/recover work is scoped by {@link createGenerationGate}.
 */
type LanguageConnectionPhase = 'idle' | 'connecting' | 'ready' | 'error' | 'recovering'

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

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

function connectionIsBusy(phase: LanguageConnectionPhase): boolean {
  return phaseAllows(phase, ['connecting', 'recovering'] as const)
}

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
  const [connection, setConnection] = createSignal<LanguageServerConnection | null>(null)
  const [client, setClient] = createSignal<IdeLanguageClient | null>(null)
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
    return connectionIsBusy(status()) ? error() : null
  })
  let connectedAt: number | null = null
  /** Generation gate so stale async connects are discarded. */
  const connectGate = createGenerationGate()
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null
  let recoveryAttempt = 0
  let currentReady: ReadyConnection | null = null
  let pendingReady: ReturnType<typeof Promise.withResolvers<ReadyConnection>> | null = null

  function setPhase(next: LanguageConnectionPhase, event: string) {
    const phase = transitionConnection(status(), next, event)
    setStatus(() => phase)
  }

  function clearRecovery(resetAttempts = true) {
    if (recoveryTimer !== null) {
      clearTimeout(recoveryTimer)
      recoveryTimer = null
    }
    if (resetAttempts) recoveryAttempt = 0
  }

  /** Forgets what the server said and ends it. Fails only if that failed. */
  function closeServer(): Promise<void> {
    currentReady = null
    setBusy(false)
    problems.clear()
    index.reset()
    setClient(() => null)
    setConnection(() => null)
    return server.close()
  }

  function scheduleRecovery(project: OpenedProject, generation: number, cause: unknown) {
    if (
      !connectGate.isCurrent(generation) ||
      projectNow()?.id !== project.id ||
      recoveryTimer !== null
    ) {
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
    const recoveryGeneration = connectGate.bump()
    if (recoveryAttempt >= LANGUAGE_SERVICE_MAX_RECOVERY_ATTEMPTS) {
      setPhase('error', 'recovery-exhausted')
      const problem = `Language server stopped after ${recoveryAttempt} reconnect attempts (${detail}).`
      setError(problem)
      log.add('error', `${problem} Restart it from the status bar.`)
      void closeServer().catch(cause => {
        log.add('error', `Disposal failed: ${messageOf(cause)}`)
      })
      return
    }
    setPhase('recovering', 'begin-recover')
    setError(() => `Language server stopped responding (${detail}). Reconnecting…`)
    // Detach the failed client immediately. Leaving it attached during the
    // reconnect backoff lets viewport features keep issuing requests to an
    // already-evicted native session and produces a cascade of failures.
    void closeServer().catch(cause => {
      if (!connectGate.isCurrent(recoveryGeneration)) return
      clearRecovery(false)
      connectGate.bump()
      setPhase('error', 'recovery-dispose-failed')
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
      if (!connectGate.isCurrent(recoveryGeneration) || projectNow()?.id !== project.id) return
      void reconnect(project)
    }, delay)
  }

  async function disconnect() {
    pendingReady?.reject(new Error('Language service is disconnected.'))
    pendingReady = null
    setIndexDisconnected(() => true)
    clearRecovery()
    connectedAt = null
    const generation = connectGate.bump()
    setPhase('idle', 'disconnect')
    setError(() => null)
    try {
      await closeServer()
    } catch (cause) {
      if (connectGate.isCurrent(generation)) {
        setPhase('error', 'disconnect-failed')
        setError(() => messageOf(cause))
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
    setIndexDisconnected(() => false)
    if (!recovering) clearRecovery()
    const generation = connectGate.bump()
    setPhase(recovering ? 'recovering' : 'connecting', recovering ? 'recover-connect' : 'connect')
    setError(() => null)
    connectedAt = null
    const started = Date.now()
    log.add(
      'info',
      recovering ? 'Reconnecting to the language server…' : 'Connecting to the language server…'
    )
    try {
      // Load the client module in parallel with the handshake.
      const clientModule = import('~/workbench/lsp/ideLanguageClient')
      void clientModule.catch(() => undefined)
      await closeServer()
      if (!connectGate.isCurrent(generation)) return
      const lsp = await server.open(
        {
          projectId: project.id,
          projectPath: project.origin === 'native' ? project.locationKey : undefined,
          directoryHandle: project.directoryHandle,
          onConnectionError: cause => scheduleRecovery(project, generation, cause),
          onOutsideChanges: changes => {
            if (!connectGate.isCurrent(generation)) return
            server.clientNow()?.storedOutside(changes)
            index.changed()
            for (const listener of outsideListeners) listener(changes)
          },
          onBusy: isBusy => {
            if (connectGate.isCurrent(generation)) setBusy(isBusy)
          }
        },
        clientModule
      )
      const { IdeLanguageClient } = await clientModule
      if (!connectGate.isCurrent(generation)) return
      const answers = requests
      if (!answers) throw new Error('Nothing answers the requests of the language server.')

      // Do not wait for the workspace seed here: the editor connects as soon
      // as the protocol handshake completes so bundled-schema completions and
      // diagnostics work during indexing. Project-derived completions appear
      // once the background seed lands (the server tolerates an empty index).
      const owner: LanguageOperationOwner = {
        project,
        isCurrent: () =>
          projectNow() === project && connectGate.isCurrent(generation) && server.isOpen(lsp)
      }
      const created = new IdeLanguageClient({
        ...clientRequests(lsp, answers, owner),
        onServerLog: log.add,
        onDiagnostics: (uri, diagnostics) => {
          // The user has no such file: visual editors ask questions with it.
          if (connectGate.isCurrent(generation) && !isLspScratchUri(uri))
            problems.record(lsp.toProjectPath(uri) ?? uri, diagnostics)
        },
        knownProblems: uri =>
          connectGate.isCurrent(generation)
            ? problems.table.languageProblems(lsp.toProjectPath(uri) ?? uri)
            : undefined,
        onProgress: (token, value) => {
          if (connectGate.isCurrent(generation)) index.recordProgress(token, value)
        },
        onBuilt: () => {
          if (connectGate.isCurrent(generation)) index.built()
        }
      })
      server.attach(created)

      await created.connect(lsp)
      if (!connectGate.isCurrent(generation)) {
        return
      }

      currentReady = { connection: lsp, client: created }
      readyGate.resolve(currentReady)
      setConnection(() => lsp)
      setClient(() => created)
      setPhase('ready', 'handshake-complete')
      markStartup(STARTUP_MARKS.lspReady)
      setError(() => null)
      connectedAt = Date.now()
      log.add('info', `Connected in ${connectedAt - started} ms.`)
      void lsp.ready.then(
        () => {
          if (!connectGate.isCurrent(generation)) return
          index.complete()
          log.add('info', `Project indexed in ${Date.now() - started} ms.`)
          void lsp
            .waitForDiagnostics()
            .then(() => {
              if (!connectGate.isCurrent(generation)) return
              problems.flush()
              index.settleDiagnostics()
              markStartup(STARTUP_MARKS.diagnosticsSettled)
            })
            .catch(() => undefined)
        },
        cause => {
          if (connectGate.isCurrent(generation)) {
            const message = `Project indexing failed: ${messageOf(cause)}`
            index.fail(message)
            log.add('error', message)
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
        await closeServer()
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
        const message = messageOf(failure)
        setError(message)
        setPhase('error', 'connect-failed')
        log.add('error', `Connection failed: ${message}`)
      }
    }
  }

  async function bindProject(project: OpenedProject) {
    await openConnection(project, 'connect')
  }

  async function reconnect(project?: OpenedProject) {
    const target = project ?? projectNow()
    if (!target) return
    await openConnection(target, 'recover')
  }

  const applyProject = (next: OpenedProject | null) => {
    if (next) void bindProject(next)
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
    clearRecovery()
    await bindProject(project)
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
      generation = connectGate.generation
    if (!project) throw new Error('No project is open.')
    const connected =
      currentReady ??
      (await (pendingReady?.promise ??
        Promise.reject(new Error('Language service is unavailable.'))))
    if (!connected) throw new Error('Language service is unavailable.')
    await connected.connection.ready
    if (
      projectNow() !== project ||
      !connectGate.isCurrent(generation) ||
      currentReady !== connected
    )
      throw new Error('Workspace operation is stale')
    return connected.connection
  }

  /** Find what names `from` by path, before it moves. Returns what makes that name `to`. */
  async function updateFileReferences(from: string, to: string) {
    const lsp = await waitForIndex()
    const owned = currentReady
    if (!owned || owned.connection !== lsp || currentReady !== owned)
      throw new Error('Workspace operation is stale')
    return owned.client.edits.updateFileReferences(lsp.toFileUri(from), lsp.toFileUri(to))
  }

  const captureWorkspaceFileChanges = createFileChanges({
    projectNow,
    connections: connectGate,
    readyNow: () => currentReady,
    index
  })

  function captureIndex() {
    const ready = currentReady,
      project = projectNow(),
      revision = index.revisionNow()
    return ready && project && index.isReadyNow()
      ? {
          connection: ready.connection,
          revision,
          isCurrent: () =>
            currentReady === ready &&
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
    bindProject,
    disconnect
  }
}

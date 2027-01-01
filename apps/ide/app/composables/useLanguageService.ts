import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import { onCleanup, runWithOwner, createMemo, createSignal } from '@solidjs/signals'

import type { Diagnostic as LspDiagnostic } from 'vscode-languageserver-protocol'
import type { PeekLease } from '@salplabs/pegea/extensions/peek'
import type { EditorDocument } from '@salplabs/pegea/document'
import type { IdeLanguageClient, LspWorkDoneProgress } from '~/workbench/lsp/ideLanguageClient'
import type { WorkspaceFiles, WorkspaceTextEdits } from '~/workbench/lsp/workspaceEdits'
import { isLspScratchUri } from '~/workbench/lsp/lspScratch'
import {
  LanguageServerReleaseError,
  openLanguageServer,
  type LanguageServerConnection,
  type OutsideChanges,
  type OpenedProject
} from '@salplabs/ide-runtime/browser'
import { assertPhase, createGenerationGate, phaseAllows, untilAborted } from '@salplabs/task-queue'
import { ProblemTable } from '~/utils/problemTable'
import { STARTUP_MARKS, markStartup } from '~/utils/startupMarks'
import { isProjectTypesPath } from '@salplabs/ide-runtime/protocol'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { readVanillaFile } from '~/shared/vanillaSource'
import { releaseFor } from '~/shared/preview/layeredFiles'
import type { ProjectSelection } from '~/utils/projectOperation'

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

/** What the editor and the language server ask of the workbench while they are connected. */
export type LanguageRequests = {
  loadFile: (
    path: string,
    owner: LanguageOperationOwner
  ) => Promise<{ path: string; content: string } | null>
  /** The text of a file that is open in the IDE. */
  documentOf: WorkspaceFiles['documentOf']
  workspaceDocuments: WorkspaceFiles['workspaceDocuments']
  acquirePeek?(
    path: string,
    content: string | undefined,
    owner: LanguageOperationOwner
  ): PeekLease | null
  /** Opens a file for an edit, without showing it. `text` is what the edit was made for. */
  openDocument: (
    path: string,
    text: string,
    owner: LanguageOperationOwner
  ) => Promise<EditorDocument | null>
  applyTextEdits?(edits: WorkspaceTextEdits, owner: LanguageOperationOwner): Promise<boolean>
  /** Shows a file through the shell's file openers. */
  openLocation: (
    path: string,
    position: { line: number; character: number } | undefined,
    owner: LanguageOperationOwner,
    inTab?: boolean
  ) => Promise<unknown> | void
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
}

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
  /** Revision of the Rust project index visible to preview consumers. */
  let indexVersion = 0
  /** Single owner for index readiness; ready/failure signals are projections. */
  let indexState: LanguageIndexState = { phase: 'pending', failure: null }
  const [indexRevision, setIndexRevision] = createSignal(0)
  /** Changes when the index takes in a finished build, without an edit. */
  const [builtRevision, setBuiltRevision] = createSignal(0)
  const [indexReady, setIndexReady] = createSignal(false)
  const [diagnosticsSettled, setDiagnosticsSettled] = createSignal(false)
  const [indexFailure, setIndexFailure] = createSignal<string | null>(null)
  const [indexDisconnected, setIndexDisconnected] = createSignal(false)
  const indexError = createMemo(() => {
    if (indexReady()) return null
    if (indexFailure()) return indexFailure()
    if (status() === 'idle' && indexDisconnected()) return 'Language service is disconnected.'
    if (status() === 'error') return error() ?? 'Language service is unavailable.'
    // A reconnect has detached the failed transport. Local editors remain
    // usable, but linked seeds must stop waiting until recovery succeeds.
    return connectionIsBusy(status()) ? error() : null
  })
  function setIndex(next: LanguageIndexState) {
    indexState = next
    setIndexReady(() => next.phase === 'ready')
    setIndexFailure(() => next.failure)
  }
  /** The server's initial project scan, or null when it is not running. */
  const [indexing, setIndexing] = createSignal<LanguageServiceIndexing | null>(null)
  /** The problems of the project. The language server's go in here, and others add theirs. */
  const problemTable = new ProblemTable()
  const [problemRevision, setProblemRevision] = createSignal(0)
  const pendingProblems = new Map<string, readonly LspDiagnostic[]>()
  let problemsTimer: ReturnType<typeof setTimeout> | null = null
  /** Lifecycle events and server log messages for the current IDE session. */
  const [log, setLog] = createSignal<readonly LanguageServiceLogEntry[]>([])
  let nextLogId = 0
  let connectedAt: number | null = null
  /** Generation gate so stale async connects are discarded. */
  const connectGate = createGenerationGate()
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null
  let recoveryAttempt = 0
  // Own resources as soon as they open, including while initialize is pending.
  // Reactive editor state is published only after the handshake succeeds.
  let ownedConnection: LanguageServerConnection | null = null
  let ownedClient: IdeLanguageClient | null = null
  type ReadyConnection = {
    connection: LanguageServerConnection
    client: IdeLanguageClient
  }
  let currentReady: ReadyConnection | null = null
  let pendingReady: ReturnType<typeof Promise.withResolvers<ReadyConnection>> | null = null
  let logSnapshot: readonly LanguageServiceLogEntry[] = []
  let indexingSnapshot: LanguageServiceIndexing | null = null
  /** What is still ending. Rejects if something could not be released. */
  const releases = new Set<Promise<void>>()
  /** Ends the server that is opening. A new one only opens once this one is gone. */
  let opening: AbortController | null = null

  function setPhase(next: LanguageConnectionPhase, event: string) {
    const phase = transitionConnection(status(), next, event)
    setStatus(() => phase)
  }

  function appendLog(level: LanguageServiceLogLevel, message: string) {
    const entry = Object.freeze({ id: ++nextLogId, time: Date.now(), level, message })
    const next =
      logSnapshot.length >= LOG_LIMIT ? logSnapshot.slice(1 - LOG_LIMIT) : logSnapshot.slice()
    next.push(entry)
    logSnapshot = next
    setLog(next)
  }

  function clearLog() {
    logSnapshot = []
    setLog([])
  }

  function flushProblems() {
    problemsTimer = null
    if (!pendingProblems.size) return
    for (const [path, diagnostics] of pendingProblems)
      problemTable.set('language', path, diagnostics)
    pendingProblems.clear()
    setProblemRevision(problemTable.revision)
  }

  function recordProblems(path: string, diagnostics: readonly LspDiagnostic[]) {
    pendingProblems.set(path, diagnostics)
    if (problemsTimer === null) problemsTimer = setTimeout(flushProblems, PROBLEMS_FLUSH_MS)
  }

  function resetServerState() {
    setBusy(false)
    if (problemsTimer !== null) clearTimeout(problemsTimer)
    problemsTimer = null
    pendingProblems.clear()
    problemTable.clear('language')
    setProblemRevision(problemTable.revision)
    indexingSnapshot = null
    setIndexing(() => null)
    setDiagnosticsSettled(() => false)
    setIndex({ phase: 'pending', failure: null })
  }

  /** An extension's guest compiling on first use, shown like indexing. */
  function recordCompile(value: LspWorkDoneProgress) {
    if (value.kind === 'end') {
      setIndexing(indexingSnapshot)
      return
    }
    if (value.kind === 'begin' && value.title) appendLog('info', `${value.title}…`)
    setIndexing({
      percentage: null,
      message: value.message ?? null,
      label: value.title ? `${value.title}…` : 'Compiling extension…'
    })
  }

  function recordProgress(value: LspWorkDoneProgress) {
    if (value.kind === 'end') {
      indexingSnapshot = null
      setIndexing(null)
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
    setIndexing(indexingSnapshot)
  }

  function clearRecovery(resetAttempts = true) {
    if (recoveryTimer !== null) {
      clearTimeout(recoveryTimer)
      recoveryTimer = null
    }
    if (resetAttempts) recoveryAttempt = 0
  }

  /** Ends the server, also one that is still opening, and fails only if that failed. */
  async function disposeCurrent() {
    opening?.abort()
    opening = null
    const previousClient = ownedClient
    const previousConnection = ownedConnection
    ownedClient = null
    ownedConnection = null
    currentReady = null
    resetServerState()
    setClient(() => null)
    setConnection(() => null)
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
    const results = await Promise.allSettled(current)
    for (const release of current) releases.delete(release)
    const failures = results.flatMap(result =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Language service disposal failed')
  }

  function scheduleRecovery(project: OpenedProject, generation: number, cause: unknown) {
    if (
      !connectGate.isCurrent(generation) ||
      projectNow()?.id !== project.id ||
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
      const problem = `Language server stopped after ${recoveryAttempt} reconnect attempts (${detail}).`
      setError(problem)
      appendLog('error', `${problem} Restart it from the status bar.`)
      void disposeCurrent().catch(cause => {
        appendLog(
          'error',
          `Disposal failed: ${cause instanceof Error ? cause.message : String(cause)}`
        )
      })
      return
    }
    setPhase('recovering', 'begin-recover')
    setError(() => `Language server stopped responding (${detail}). Reconnecting…`)
    // Detach the failed client immediately. Leaving it attached during the
    // reconnect backoff lets viewport features keep issuing requests to an
    // already-evicted native session and produces a cascade of failures.
    void disposeCurrent().catch(cause => {
      if (!connectGate.isCurrent(recoveryGeneration)) return
      clearRecovery(false)
      connectGate.bump()
      setPhase('error', 'recovery-dispose-failed')
      setError(() => (cause instanceof Error ? cause.message : String(cause)))
    })
    const delay = Math.min(250 * 2 ** recoveryAttempt, 4_000)
    recoveryAttempt += 1
    appendLog(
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
      await disposeCurrent()
    } catch (cause) {
      if (connectGate.isCurrent(generation)) {
        setPhase('error', 'disconnect-failed')
        setError(() => (cause instanceof Error ? cause.message : String(cause)))
      }
      throw cause
    }
  }

  /**
   * Opens a server and makes it `ownedConnection`. Until then `disposeCurrent()` ends it, and
   * doesn't wait for a host that never answers.
   */
  async function openServer(
    project: OpenedProject,
    generation: number,
    clientModule: Promise<unknown>
  ): Promise<LanguageServerConnection> {
    const current = new AbortController()
    opening = current
    const { signal } = current
    const opened = (async () => {
      const lsp = await openLanguageServer({
        projectId: project.id,
        projectPath: project.origin === 'native' ? project.locationKey : undefined,
        directoryHandle: project.directoryHandle,
        signal,
        onConnectionError: cause => scheduleRecovery(project, generation, cause),
        onOutsideChanges: changes => {
          if (!connectGate.isCurrent(generation)) return
          ownedClient?.storedOutside(changes)
          setIndexRevision(++indexVersion)
          for (const listener of outsideListeners) listener(changes)
        },
        onBusy: isBusy => {
          if (connectGate.isCurrent(generation)) setBusy(isBusy)
        }
      })
      try {
        await untilAborted(clientModule, signal)
        signal.throwIfAborted()
      } catch (cause) {
        try {
          await lsp.dispose()
        } catch (releaseCause) {
          throw new LanguageServerReleaseError(
            [cause, releaseCause],
            'Language service connection and disposal failed',
            { cause }
          )
        }
        throw cause
      }
      ownedConnection = lsp
      return lsp
    })()
    // An opening that fails otherwise is no concern of the server that replaces it.
    const released = opened.then(
      () => {},
      cause => {
        if (cause instanceof LanguageServerReleaseError) throw cause
      }
    )
    void released.catch(() => undefined)
    releases.add(released)
    try {
      return await opened
    } finally {
      releases.delete(released)
      if (opening === current) opening = null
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
    appendLog(
      'info',
      recovering ? 'Reconnecting to the language server…' : 'Connecting to the language server…'
    )
    try {
      // Load the client module in parallel with the handshake.
      const clientModule = import('~/workbench/lsp/ideLanguageClient')
      void clientModule.catch(() => undefined)
      await disposeCurrent()
      if (!connectGate.isCurrent(generation)) return
      const lsp = await openServer(project, generation, clientModule)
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
          projectNow() === project && connectGate.isCurrent(generation) && ownedConnection === lsp
      }
      const created = new IdeLanguageClient({
        rootUri: lsp.rootUri,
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
          const result = await answers.loadFile(path, owner)
          return owner.isCurrent() ? result : null
        },
        documentOf: path => (owner.isCurrent() ? answers.documentOf(path) : undefined),
        workspaceDocuments: () => (owner.isCurrent() ? answers.workspaceDocuments() : []),
        acquirePeek: (path, content) =>
          owner.isCurrent() ? (answers.acquirePeek?.(path, content, owner) ?? null) : null,
        openDocument: async (path, text) => {
          const document = owner.isCurrent() ? await answers.openDocument(path, text, owner) : null
          return owner.isCurrent() ? document : null
        },
        applyTextEdits: answers.applyTextEdits && (edits => answers.applyTextEdits!(edits, owner)),
        openLocation: (path, position, inTab) => {
          if (owner.isCurrent()) return answers.openLocation(path, position, owner, inTab)
        },
        storeText: (path, source) => {
          if (owner.isCurrent())
            void lsp.applyWorkspaceFileChange({ path, source }).catch(() => undefined)
        },
        renameFile:
          answers.renameFile &&
          (async (oldPath, newPath, content) => {
            if (!owner.isCurrent()) return false
            const applied = await answers.renameFile!(oldPath, newPath, content, owner)
            return owner.isCurrent() && applied
          }),
        createFile:
          answers.createFile &&
          (async (path, input) => {
            if (!owner.isCurrent()) return false
            const applied = await answers.createFile!(path, input, owner)
            return owner.isCurrent() && applied
          }),
        deleteFile:
          answers.deleteFile &&
          (async (path, input) => {
            if (!owner.isCurrent()) return false
            const applied = await answers.deleteFile!(path, input, owner)
            return owner.isCurrent() && applied
          }),
        onServerLog: (level, message) => appendLog(level, message),
        onDiagnostics: (uri, diagnostics) => {
          // The user has no such file: visual editors ask questions with it.
          if (connectGate.isCurrent(generation) && !isLspScratchUri(uri))
            recordProblems(lsp.toProjectPath(uri) ?? uri, diagnostics)
        },
        knownProblems: uri =>
          connectGate.isCurrent(generation)
            ? problemTable.languageProblems(lsp.toProjectPath(uri) ?? uri)
            : undefined,
        onProgress: (token, value) => {
          if (!connectGate.isCurrent(generation)) return
          if (token === INDEXING_PROGRESS_TOKEN) recordProgress(value)
          else if (token === EXTENSION_PROGRESS_TOKEN) recordCompile(value)
        },
        onBuilt: () => {
          if (connectGate.isCurrent(generation)) setBuiltRevision(previous => previous + 1)
        }
      })
      ownedClient = created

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
      appendLog('info', `Connected in ${connectedAt - started} ms.`)
      void lsp.ready.then(
        () => {
          if (!connectGate.isCurrent(generation)) return
          setIndex({ phase: 'ready', failure: null })
          setIndexRevision(++indexVersion)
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
              setDiagnosticsSettled(() => true)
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
        setError(message)
        setPhase('error', 'connect-failed')
        appendLog('error', `Connection failed: ${message}`)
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
    appendLog('info', 'Restart requested.')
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
      ...logSnapshot
        .slice(-100)
        .map(entry => `${new Date(entry.time).toISOString()} [${entry.level}] ${entry.message}`)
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

  type FileChange = { path: string; source: DraftSource | null; revision?: number }

  /** Whether the server has to be told about a change that it does not follow already. */
  function needsText({ connection, client }: ReadyConnection, change: FileChange): boolean {
    const uri = connection.toFileUri(change.path)
    if (change.source !== null && change.revision === undefined) return !client.follows(uri)
    client.stored(uri)
    return true
  }

  /** Capture both project identity and connection generation before caller IO. */
  function captureWorkspaceFileChanges() {
    const project = projectNow()
    const generation = connectGate.generation
    const ready = currentReady
    const isCurrent = () => projectNow() === project && connectGate.isCurrent(generation)
    const notify = async (path: string, source: DraftSource | null, revision?: number) => {
      if (!isCurrent()) return
      // An operation admitted during handshake may publish into that same
      // generation once it becomes ready, but never into a reconnect.
      const target = ready ?? currentReady
      const change = { path, source, revision }
      try {
        if (target && needsText(target, change))
          await target.connection.applyWorkspaceFileChange({
            path,
            source: source?.toString() ?? null,
            revision
          })
      } catch (error) {
        if (isCurrent() && currentReady === target) throw error
      }
      if (isCurrent() && currentReady === target) setIndexRevision(++indexVersion)
    }
    return Object.assign(notify, {
      async batch(changes: readonly (FileChange & { source: string | null })[]) {
        if (!isCurrent()) return
        const target = ready ?? currentReady
        if (!target) return
        for (let offset = 0; offset < changes.length; offset += 128) {
          if (!isCurrent()) return
          const chunk = changes
            .slice(offset, offset + 128)
            .filter(change => needsText(target, change))
          try {
            if (chunk.length) await target.connection.applyWorkspaceFileChanges(chunk)
          } catch (error) {
            if (isCurrent() && currentReady === target) throw error
          }
          if (isCurrent() && currentReady === target) setIndexRevision(++indexVersion)
        }
      }
    })
  }

  function captureIndex() {
    const ready = currentReady,
      project = projectNow(),
      revision = indexVersion
    const indexIsReady = indexState.phase === 'ready'
    return ready && project && indexIsReady
      ? {
          connection: ready.connection,
          revision,
          isCurrent: () =>
            currentReady === ready &&
            projectNow() === project &&
            indexState.phase === 'ready' &&
            indexVersion === revision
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
    indexRevision,
    builtRevision,
    indexReady,
    diagnosticsSettled,
    indexError,
    indexing,
    problemTable,
    problemRevision,
    log,
    clearLog,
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

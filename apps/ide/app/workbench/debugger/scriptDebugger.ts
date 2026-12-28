import {
  type Accessor,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  runWithOwner,
  getContext,
  getOwner,
  onCleanup,
  setContext
} from '@solidjs/signals'
import {
  assertPhase,
  createGenerationGate,
  phaseAllows,
  type GenerationGate
} from '@salpland/task-queue'

import { MINECRAFT_LINK_PORT } from '@salpland/protocol'
import type {
  DebuggerCommand,
  DebuggerModule,
  DebuggerPlugin,
  DebuggerRequest,
  DebuggerResponse,
  MinecraftLinkState,
  PackReload
} from '@salpland/ide-runtime/protocol'
import {
  browserStorage,
  readStored,
  writeStored,
  type PersistentStorage
} from '~/utils/persistentStorage'
import { moduleOf, sameUuid } from './scriptModules'

/** Private session phase machine. Callers never import transition helpers — only host commands and projections. */

type DebuggerSessionPhase =
  | { kind: 'idle' }
  | { kind: 'building' }
  | { kind: 'listening'; sessionId: string }
  | { kind: 'connecting'; sessionId: string }
  | {
      kind: 'configuring'
      sessionId: string
      configured: boolean
      busy: boolean
      flight: number | null
      peerConfirmed: boolean
    }
  | { kind: 'running'; sessionId: string }
  | { kind: 'paused'; sessionId: string }

export type DebuggerStatus = DebuggerSessionPhase['kind']

type DebuggerSessionMachine = {
  phase: DebuggerSessionPhase
  gate: GenerationGate
}

function initialDebuggerSession(): DebuggerSessionMachine {
  return { phase: { kind: 'idle' }, gate: createGenerationGate() }
}

function debuggerStatusOf(phase: DebuggerSessionPhase): DebuggerStatus {
  return phase.kind
}

function debuggerSessionId(phase: DebuggerSessionPhase): string | null {
  return phase.kind === 'idle' || phase.kind === 'building' ? null : phase.sessionId
}

function debuggerConfigured(phase: DebuggerSessionPhase): boolean {
  if (phase.kind === 'configuring') return phase.configured
  return phaseAllows(phase.kind, ['running', 'paused'] as const)
}

function debuggerConfigurationBusy(phase: DebuggerSessionPhase): boolean {
  return phase.kind === 'configuring' && phase.busy
}

function debuggerPeerConfirmed(phase: DebuggerSessionPhase): boolean {
  return phase.kind === 'configuring' ? phase.peerConfirmed : false
}

function debuggerConfigurationFlight(phase: DebuggerSessionPhase): number | null {
  return phase.kind === 'configuring' ? phase.flight : null
}

function beginDebuggerBuild(machine: DebuggerSessionMachine): DebuggerSessionMachine {
  assertPhase(machine.phase.kind, ['idle'] as const, 'build')
  return { ...machine, phase: { kind: 'building' } }
}

function beginDebuggerListen(
  machine: DebuggerSessionMachine,
  sessionId: string
): DebuggerSessionMachine {
  // A session listens again once Minecraft disconnected, such as to join its world again.
  assertPhase(
    machine.phase.kind,
    ['idle', 'building', 'configuring', 'running', 'paused'] as const,
    'listen'
  )
  return { ...machine, phase: { kind: 'listening', sessionId } }
}

function beginDebuggerConnect(
  machine: DebuggerSessionMachine,
  sessionId: string
): DebuggerSessionMachine {
  assertPhase(machine.phase.kind, ['idle', 'building', 'listening'] as const, 'connect')
  return { ...machine, phase: { kind: 'connecting', sessionId } }
}

function beginDebuggerConfigure(
  machine: DebuggerSessionMachine,
  sessionId: string,
  configured: boolean
): DebuggerSessionMachine {
  assertPhase(
    machine.phase.kind,
    ['connecting', 'listening', 'building', 'idle'] as const,
    'configure'
  )
  return {
    ...machine,
    phase: {
      kind: 'configuring',
      sessionId,
      configured,
      busy: false,
      flight: null,
      peerConfirmed: false
    }
  }
}

function setDebuggerPeerConfirmed(
  machine: DebuggerSessionMachine,
  confirmed: boolean
): DebuggerSessionMachine {
  if (machine.phase.kind !== 'configuring') return machine
  return { ...machine, phase: { ...machine.phase, peerConfirmed: confirmed } }
}

function beginDebuggerConfigurationFlight(
  machine: DebuggerSessionMachine,
  flight: number
): DebuggerSessionMachine {
  if (machine.phase.kind !== 'configuring') return machine
  if (machine.phase.flight === flight) return machine
  return { ...machine, phase: { ...machine.phase, busy: true, flight } }
}

function markDebuggerConfigured(machine: DebuggerSessionMachine): DebuggerSessionMachine {
  assertPhase(machine.phase.kind, ['configuring'] as const, 'markConfigured')
  if (machine.phase.kind !== 'configuring') return machine
  return { ...machine, phase: { ...machine.phase, configured: true } }
}

function finishDebuggerConfigurationFlight(
  machine: DebuggerSessionMachine,
  flight: number
): DebuggerSessionMachine {
  if (machine.phase.kind !== 'configuring' || machine.phase.flight !== flight) return machine
  return { ...machine, phase: { ...machine.phase, busy: false, flight: null } }
}

function enterDebuggerRunning(machine: DebuggerSessionMachine): DebuggerSessionMachine {
  const sessionId = debuggerSessionId(machine.phase)
  if (!sessionId) throw new Error('Cannot enter running without a session')
  assertPhase(machine.phase.kind, ['configuring', 'paused', 'running'] as const, 'run')
  return { ...machine, phase: { kind: 'running', sessionId } }
}

function enterDebuggerPaused(machine: DebuggerSessionMachine): DebuggerSessionMachine {
  const sessionId = debuggerSessionId(machine.phase)
  if (!sessionId) throw new Error('Cannot enter paused without a session')
  assertPhase(machine.phase.kind, ['running', 'paused'] as const, 'pause')
  return { ...machine, phase: { kind: 'paused', sessionId } }
}

function resetDebuggerSession(machine: DebuggerSessionMachine): DebuggerSessionMachine {
  machine.gate.bump()
  return { phase: { kind: 'idle' }, gate: machine.gate }
}

function disposeDebuggerSession(machine: DebuggerSessionMachine): DebuggerSessionMachine {
  machine.gate.dispose()
  return { phase: { kind: 'idle' }, gate: machine.gate }
}

export type Frame = {
  id: number
  name: string
  filename: string
  line: number
  column: number
  unmapped?: boolean
}
export type Variable = {
  name: string
  value: string
  type?: string
  variablesReference?: number
}
export type Scope = { name: string; reference: number; expensive?: boolean }
export type SourceLink = { text: string; path: string; line: number; column: number }
type ConsoleLevel = 'debug' | 'log' | 'warn' | 'error' | 'input' | 'result' | 'system'
export type ConsoleEntry = {
  id: number
  level: ConsoleLevel
  text: string
  links?: SourceLink[]
  count: number
}
export type WatchResult = { value: string; type?: string; reference?: number; error?: boolean }
export type ConnectionMode = 'listen' | 'attach'

export function debuggerPath(path: string): string {
  return path
    .replaceAll('\\', '/')
    .replace(/^.*?\/scripts\//, 'scripts/')
    .replace(/^\.\//, '')
}
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string')
    return error.message
  return String(error)
}
const isLoopback = (host: string) => ['localhost', '127.0.0.1', '::1'].includes(host.trim())

type Project = { rootPath: string; mode: 'debug' | 'production'; profile?: string }
export type SetupContext = {
  project: () => Project | null
  build: () => Promise<void>
  revealOutput?: (path: string) => Promise<void>
}
type Send = (request: DebuggerRequest) => Promise<unknown>
type OpenFile = (
  path: string,
  line: number,
  column: number
) => string | undefined | Promise<string | undefined>
type Attached = Extract<DebuggerResponse, { type: 'attached' }>
type Waiting = Extract<DebuggerResponse, { type: 'waiting' }>
/** The service tells when scripts were loaded again, whoever asked for it. */
type ReloadEvent = { reload: PackReload; state: 'sent' | 'ran' | 'held' | 'needed' | 'waiting' }
type BreakpointResult = {
  line: number
  boundLine?: number
  verified: boolean
  message?: string | null
}

/** Minecraft's `PrintEvent.logLevel` uses the VS Code debug adapter levels. */
const LOG_LEVELS: ConsoleLevel[] = ['debug', 'log', 'warn', 'error', 'error']
const STOP_REASONS: Record<string, string> = {
  breakpoint: 'Paused on breakpoint',
  exception: 'Paused on exception',
  step: 'Paused after step',
  pause: 'Paused',
  entry: 'Paused on entry'
}
const POLL_WAIT_MS = 1500
/** Where `/script debugger listen` waits unless told otherwise. */
const MINECRAFT_PORT = 19144

type DebuggerConnectionSettings = {
  mode: ConnectionMode
  host: string
  /** Where Minecraft listens, when Salp connects to it. */
  port: number
  buildFirst: boolean
  connectHost: string
  bindHost: '127.0.0.1' | '0.0.0.0'
  pauseOnExceptions: boolean
  breakpointsActive: boolean
}

type DebuggerConfigurationPatch = {
  target?: string
  passcode?: string
  peerConfirmed?: boolean
}

export function createScriptDebugger(send: Send, openFile: OpenFile, context: SetupContext) {
  // Draft holds UI/protocol journal only. Session lifecycle truth lives on `session.phase`.
  const draft = {
    inspectionVersion: 0,
    mode: 'listen' as ConnectionMode,
    host: 'localhost',
    port: MINECRAFT_PORT,
    buildFirst: true,
    connectHost: '',
    /** Where Minecraft on another device reaches this computer, unless the user knows better. */
    lanAddress: null as string | null,
    bindHost: '127.0.0.1' as '127.0.0.1' | '0.0.0.0',
    pauseOnExceptions: false,
    breakpointsActive: true,
    available: true,
    error: '',
    warnings: [] as string[],
    modules: [] as DebuggerModule[],
    plugins: [] as DebuggerPlugin[],
    target: '',
    passcode: '',
    requiresPasscode: false,
    peerAddress: '',
    peerTrusted: false,
    /** What Salp waits for while Minecraft isn't attached. */
    link: null as MinecraftLinkState | null,
    /** The script packs of a connected game that lacks this project's. */
    loadedPacks: null as DebuggerPlugin[] | null,
    /** Debugging this pack takes joining the world again, which the user decides. */
    needsRejoin: false,
    mappingCount: 0,
    lastBuildFailed: false,
    thread: 0,
    stopReason: '',
    frames: [] as Frame[],
    selectedFrame: null as Frame | null,
    sourcePath: null as string | null,
    scopes: [] as Scope[],
    /** The scopes and watches of the selected frame are being read. */
    inspecting: false,
    children: {} as Record<number, Variable[]>,
    /** Why the children of a reference couldn't be read, until they are asked for again. */
    childErrors: {} as Record<number, string>,
    watches: [] as string[],
    watchResults: {} as Record<string, WatchResult>,
    breakpoints: {} as Record<string, number[]>,
    verified: {} as Record<string, number[]>,
    breakpointMessages: {} as Record<string, Record<number, string>>,
    output: [] as ConsoleEntry[],
    history: [] as string[]
  }
  let session = initialDebuggerSession()
  const sessionProjection = () => ({
    status: debuggerStatusOf(session.phase),
    sessionId: debuggerSessionId(session.phase),
    configured: debuggerConfigured(session.phase),
    configurationBusy: debuggerConfigurationBusy(session.phase),
    peerConfirmed: debuggerPeerConfirmed(session.phase)
  })
  const project = () => ({ ...draft, ...sessionProjection() })
  const [read, publish] = createSignal(project())
  const commit = (edit: (state: typeof draft) => void, sessionChanged = false) => {
    const before = [draft.selectedFrame, draft.scopes]
    edit(draft)
    if (
      sessionChanged ||
      before.some((value, index) => value !== [draft.selectedFrame, draft.scopes][index])
    ) {
      draft.inspectionVersion++
    }
    runWithOwner(null, () => publish(project()))
  }
  const commitSession = (edit?: (state: typeof draft) => void) => {
    commit(edit ?? (() => {}), true)
  }
  const snapshot = () => project()
  /** Patch non-session draft fields. Session lifecycle goes through start/configure/dispose/pause/continue. */
  const applyState = (patch: Partial<typeof draft>) =>
    commit(state => {
      Object.assign(state, patch)
    })

  // Connection settings (persisted by the panel; passcodes never are).

  /** What Minecraft on another device runs to connect here. */
  const remoteCommand = createMemo(
    () =>
      `/script debugger connect ${read().connectHost.trim() || read().lanAddress || '<this computer’s address>'} ${MINECRAFT_LINK_PORT}`
  )
  /** What Minecraft runs so that Salp can connect to it. */
  const listenCommand = createMemo(() => `/script debugger listen ${read().port}`)

  // Session

  // Paused state

  /** Children by variables reference; references are only valid for the current pause. */

  // Breakpoints and console

  const connected = createMemo(() => {
    const status = read().status
    return status === 'running' || status === 'paused'
  })
  const statusLabel = createMemo(() => {
    switch (read().status) {
      case 'idle':
        return 'Not connected'
      case 'building':
        return 'Building scripts…'
      case 'listening':
        return 'Waiting for Minecraft…'
      case 'connecting':
        return 'Connecting to Minecraft…'
      case 'configuring':
        return 'Choose a script pack'
      case 'running':
        return 'Running'
      case 'paused':
        return STOP_REASONS[read().stopReason] ?? 'Paused'
    }
    return ''
  })
  const currentSessionId = () => debuggerSessionId(session.phase)
  const currentStatus = () => debuggerStatusOf(session.phase)
  const isConfigured = () => debuggerConfigured(session.phase)
  const isPeerConfirmed = () => debuggerPeerConfirmed(session.phase)

  let timer: ReturnType<typeof setTimeout> | undefined
  let execution = 0
  let inspection = 0
  let watchRefresh = 0
  let consoleId = 0

  const breakpointWrites = new Map<string, Promise<void>>()
  const generation = () => session.gate.generation
  const isCurrent = (epoch: number) => session.gate.isCurrent(epoch)

  function log(level: ConsoleLevel, text: string, links?: SourceLink[]) {
    const last = draft.output.at(-1)
    // Collapse repeated output (tick loops) into one row with a counter.
    if (
      last &&
      last.level === level &&
      last.text === text &&
      level !== 'input' &&
      level !== 'result'
    ) {
      commit(state => {
        state.output = [...draft.output.slice(0, -1), { ...last, count: last.count + 1 }]
      })
      return
    }
    commit(state => {
      state.output = [
        ...draft.output.slice(-499),
        { id: ++consoleId, level, text, links, count: 1 }
      ]
    })
  }
  function clearConsole() {
    commit(state => {
      state.output = []
    })
  }
  function fail(epoch: number, e: unknown) {
    if (isCurrent(epoch))
      commit(state => {
        state.error = errorMessage(e)
      })
  }

  async function command(name: DebuggerCommand, args: Record<string, unknown> = {}) {
    const id = currentSessionId()
    if (!id) throw new Error('Connect to Minecraft first')
    const response = (await send({ type: 'command', sessionId: id, command: name, args })) as {
      value: unknown
    }
    if (id !== currentSessionId()) throw new Error('Debugger session changed')
    return response.value
  }

  function activeLines(path: string) {
    return draft.breakpointsActive ? [...(draft.breakpoints[path] ?? [])] : []
  }
  async function syncBreakpoints(path: string) {
    const previous = breakpointWrites.get(path) ?? Promise.resolve()
    const epoch = generation()
    const write = previous
      .catch(() => {})
      .then(async () => {
        if (!currentSessionId() || !isConfigured() || !isCurrent(epoch)) return
        const lines = activeLines(path)
        const result = (await command('setBreakpoints', { path, breakpoints: lines })) as {
          breakpoints?: BreakpointResult[]
        }
        if (!isCurrent(epoch) || lines.join() !== activeLines(path).join()) return
        const results = result.breakpoints ?? []
        const messages: Record<number, string> = {}
        const accepted: number[] = []
        const moved = new Map<number, number>()
        lines.forEach((line, i) => {
          const entry = results[i]
          const bound = entry?.boundLine ?? line
          if (bound !== line) moved.set(line, bound)
          if (entry?.verified) accepted.push(bound)
          else messages[bound] = entry?.message ?? 'Breakpoint is not mapped to the running script'
        })
        commit(state => {
          state.verified = { ...draft.verified, [path]: accepted }
        })
        commit(state => {
          state.breakpointMessages = { ...draft.breakpointMessages, [path]: messages }
        })
        // Lines without code move to the next executable line, like other JS debuggers.
        if (moved.size)
          setBreakpoints(
            path,
            (draft.breakpoints[path] ?? []).map(line => moved.get(line) ?? line)
          )
      })
    breakpointWrites.set(path, write)
    try {
      await write
    } finally {
      if (breakpointWrites.get(path) === write) breakpointWrites.delete(path)
    }
  }
  function setBreakpoints(path: string, lines: number[]) {
    const next = [...new Set(lines)].filter(line => line > 0).sort((a, b) => a - b)
    const current = draft.breakpoints[path] ?? []
    if (next.join() === current.join()) return
    const { [path]: _, ...others } = draft.breakpoints
    commit(state => {
      state.breakpoints = next.length ? { ...others, [path]: next } : others
    })
    commit(state => {
      state.verified = {
        ...draft.verified,
        [path]: (draft.verified[path] ?? []).filter(line => next.includes(line))
      }
    })
    const epoch = generation()
    void syncBreakpoints(path).catch(e => fail(epoch, e))
  }
  function toggleBreakpoint(path: string, line: number) {
    const lines = draft.breakpoints[path] ?? []
    setBreakpoints(path, lines.includes(line) ? lines.filter(l => l !== line) : [...lines, line])
  }
  function clearBreakpoints() {
    for (const path of Object.keys(draft.breakpoints)) setBreakpoints(path, [])
  }
  async function syncAllBreakpoints() {
    const paths = new Set([...Object.keys(draft.breakpoints), ...Object.keys(draft.verified)])
    for (const path of paths) await syncBreakpoints(path)
  }
  function configureSettings(patch: Partial<DebuggerConnectionSettings>) {
    const previous = {
      breakpointsActive: draft.breakpointsActive,
      pauseOnExceptions: draft.pauseOnExceptions
    }
    applyState(patch)
    const epoch = generation()
    const sessionId = currentSessionId()
    if (previous.breakpointsActive !== draft.breakpointsActive && isConfigured())
      void syncAllBreakpoints().catch(cause => fail(epoch, cause))
    if (previous.pauseOnExceptions !== draft.pauseOnExceptions && sessionId && isConfigured()) {
      void send({
        type: 'setPauseOnExceptions',
        sessionId,
        enabled: draft.pauseOnExceptions
      }).catch(cause => fail(epoch, cause))
    }
  }

  function applyConfiguration(patch: DebuggerConfigurationPatch) {
    if (patch.target !== undefined)
      commit(state => {
        state.target = patch.target!
      })
    if (patch.passcode !== undefined)
      commit(state => {
        state.passcode = patch.passcode!
      })
    if (patch.peerConfirmed !== undefined && session.phase.kind === 'configuring') {
      session = setDebuggerPeerConfirmed(session, patch.peerConfirmed)
      commitSession()
    }
  }

  function clearPausedState() {
    inspection++
    watchRefresh++
    commit(state => {
      state.inspecting = false
    })
    commit(state => {
      state.frames = []
    })
    commit(state => {
      state.selectedFrame = null
    })
    commit(state => {
      state.sourcePath = null
    })
    commit(state => {
      state.scopes = []
    })
    commit(state => {
      state.children = {}
      state.childErrors = {}
    })
    commit(state => {
      state.watchResults = {}
    })
  }
  async function loadChildren(reference: number) {
    if (!reference || draft.children[reference]) return
    const run = execution
    const selection = inspection
    const settle = (edit: (state: typeof draft) => void) => {
      if (run === execution && selection === inspection) commit(edit)
    }
    const { [reference]: failed, ...childErrors } = draft.childErrors
    if (failed !== undefined) settle(state => void (state.childErrors = childErrors))
    try {
      const result = (await command('variables', { variablesReference: reference })) as Variable[]
      settle(state => {
        state.children = { ...draft.children, [reference]: result ?? [] }
      })
    } catch (cause) {
      settle(state => {
        state.childErrors = { ...draft.childErrors, [reference]: errorMessage(cause) }
      })
      throw cause
    }
  }
  async function evaluate(
    expression: string,
    frameId = draft.selectedFrame?.id,
    purpose: 'repl' | 'watch' | 'hover' = 'repl'
  ) {
    const result = (await command('evaluate', { expression, frameId, context: purpose })) as {
      result?: string
      type?: string
      variablesReference?: number
    }
    return {
      value: String(result?.result ?? ''),
      type: result?.type,
      reference: result?.variablesReference || undefined
    }
  }
  let watched: Promise<void> = Promise.resolve()
  /** Resolves early when another refresh takes over, which is {@link watched} then. */
  const refreshWatches = () => (watched = evaluateWatches())
  async function evaluateWatches() {
    if (currentStatus() !== 'paused') return
    const run = execution
    const refresh = ++watchRefresh
    const frameId = draft.selectedFrame?.id
    const results: Record<string, WatchResult> = {}
    for (const expression of draft.watches) {
      if (run !== execution || refresh !== watchRefresh) return
      try {
        results[expression] = await evaluate(expression, frameId, 'watch')
      } catch (e) {
        results[expression] = { value: errorMessage(e), error: true }
      }
    }
    if (run === execution && refresh === watchRefresh)
      commit(state => {
        state.watchResults = results
      })
  }
  function addWatch(expression: string) {
    const value = expression.trim()
    if (!value || draft.watches.includes(value)) return
    commit(state => {
      state.watches = [...draft.watches, value]
    })
    void refreshWatches()
  }
  function removeWatch(expression: string) {
    commit(state => {
      state.watches = draft.watches.filter(watch => watch !== expression)
    })
    watchRefresh++
    void refreshWatches()
  }
  function setWatches(watches: string[]) {
    commit(state => {
      state.watches = watches.filter(watch => typeof watch === 'string').slice(0, 50)
    })
    void refreshWatches()
  }
  async function selectFrame(frame: Frame, open = true) {
    const epoch = generation()
    const run = execution
    const selection = ++inspection
    watchRefresh++
    commit(state => {
      state.inspecting = true
      state.scopes = []
    })
    commit(state => {
      state.children = {}
      state.childErrors = {}
    })
    commit(state => {
      state.watchResults = {}
    })
    commit(state => {
      state.selectedFrame = frame
    })
    if (open)
      commit(state => {
        state.sourcePath = null
      })
    try {
      await inspect(
        frame,
        open,
        () => isCurrent(epoch) && run === execution && selection === inspection
      )
      // Someone may have changed the watches meanwhile.
      for (let seen; seen !== watched;) await (seen = watched)
    } finally {
      // After a rejected step, `control` inspects the frame again.
      if (isCurrent(epoch) && run === execution && selection === inspection)
        commit(state => {
          state.inspecting = false
        })
    }
  }
  async function inspect(frame: Frame, open: boolean, current: () => boolean) {
    const epoch = generation()
    if (open && !frame.unmapped) {
      let path: string | undefined
      try {
        path = await openFile(frame.filename, frame.line, frame.column || 1)
      } catch (cause) {
        // Its variables can be read without the file. Why a step was refused matters more.
        if (!draft.error) fail(epoch, cause)
      }
      if (!current()) return
      commit(state => {
        state.sourcePath = path ?? null
      })
    }
    const result = (await command('scopes', { frameId: frame.id })) as Scope[]
    if (!current()) return
    commit(state => {
      state.scopes = result ?? []
    })
    commit(state => {
      state.children = {}
      state.childErrors = {}
    })
    const first = draft.scopes.find(scope => !scope.expensive)
    await Promise.all([first ? loadChildren(first.reference) : null, refreshWatches()])
  }
  /** The call stack of this pause isn't here yet, so the frames are of the last one. */
  let stackPending = false
  async function onStopped(event: Record<string, unknown>, epoch: number) {
    session = enterDebuggerPaused(session)
    commitSession(state => {
      state.thread = Number(event.thread)
      state.stopReason = String(event.reason ?? '')
    })
    await readStack(epoch)
  }
  async function readStack(epoch: number) {
    const run = ++execution
    stackPending = true
    try {
      const stack = (await command('stackTrace', { threadId: draft.thread })) as Frame[]
      if (!isCurrent(epoch) || run !== execution || currentStatus() !== 'paused') return
      stackPending = false
      commit(state => {
        state.frames = stack ?? []
      })
      // Prefer the first frame with authored source so stepping through library code still lands somewhere useful.
      const frame = draft.frames.find(frame => !frame.unmapped) ?? draft.frames[0]
      if (frame) await selectFrame(frame)
      else clearPausedState()
    } catch (e) {
      if (isCurrent(epoch) && run === execution && stackPending) clearPausedState()
      fail(epoch, e)
    }
  }

  async function poll(epoch: number) {
    const id = currentSessionId()
    if (!id || !isCurrent(epoch)) return
    try {
      const response = (await send({ type: 'poll', sessionId: id, waitMs: POLL_WAIT_MS })) as {
        connected: boolean
        events: Record<string, unknown>[]
      }
      if (!isCurrent(epoch)) return
      for (const envelope of response.events) {
        const event = (envelope.event ?? envelope) as Record<string, unknown>
        switch (event.type) {
          case 'PrintEvent':
            log(
              LOG_LEVELS[Number(event.logLevel ?? 1)] ?? 'log',
              String(event.message ?? '').trimEnd(),
              event.sourceLinks as SourceLink[] | undefined
            )
            break
          case 'NotificationEvent':
            log('system', String(event.message ?? ''))
            break
          case 'ReloadEvent':
            await onReload(event as ReloadEvent, epoch)
            if (!isCurrent(epoch)) return
            break
          case 'disconnected':
            if (draft.mode === 'listen') break
            log(
              'system',
              `Minecraft disconnected${event.message ? `: ${String(event.message)}` : ''}`
            )
            break
          case 'ThreadEvent':
            if (typeof event.thread === 'number' && event.reason !== 'exited')
              commit(state => {
                state.thread = Number(event.thread)
              })
            break
          case 'StoppedEvent':
            await onStopped(event, epoch)
            if (!isCurrent(epoch)) return
            break
        }
      }
      if (!response.connected && draft.mode === 'listen') {
        log('system', 'Minecraft left the world. Debugging goes on when it connects again.')
        waitAgain()
        return
      }
      if (!response.connected) {
        log('system', 'Debugger disconnected. Start debugging again to reconnect.')
        await dispose()
        return
      }
    } catch (e) {
      if (!isCurrent(epoch)) return
      fail(epoch, e)
      await dispose()
      return
    }
    if (isCurrent(epoch) && currentSessionId()) timer = setTimeout(() => void poll(epoch), 0)
  }

  /** The project's module to debug: the one chosen, or the only one. */
  function ownTarget() {
    const { modules, target } = draft
    return (
      (moduleOf(modules, target) ?? (modules.length === 1 ? modules[0] : null))?.moduleUuid ?? ''
    )
  }
  async function refreshProject() {
    const project = context.project()
    if (!project) return
    const response = (await send({ type: 'project', ...project })) as {
      modules: DebuggerModule[]
      lanAddress: string | null
    }
    const current = context.project()
    if (
      !current ||
      current.rootPath !== project.rootPath ||
      current.mode !== project.mode ||
      current.profile !== project.profile
    )
      return
    commit(state => {
      state.modules = response.modules
      state.lanAddress = response.lanAddress
    })
    commit(state => {
      state.target = ownTarget()
    })
  }
  async function revealOutput(path: string) {
    try {
      await context.revealOutput?.(path)
    } catch (e) {
      commit(state => {
        state.error = `Build the project first, then open the compiled pack: ${errorMessage(e)}`
      })
    }
  }
  async function loadSources() {
    const projectContext = context.project()
    const sessionId = currentSessionId()
    if (!projectContext || !sessionId || !draft.target) return
    const epoch = generation()
    const response = (await send({
      type: 'loadSources',
      ...projectContext,
      sessionId,
      targetModuleUuid: draft.target
    })) as { maps: number; warnings: string[] }
    if (!isCurrent(epoch)) return
    commit(state => {
      state.mappingCount = response.maps
    })
    commit(state => {
      state.warnings = response.warnings
    })
  }
  /** Apply optional pack/passcode patch, then finish configuration into a running session. */
  async function configure(patch?: DebuggerConfigurationPatch) {
    if (patch) applyConfiguration(patch)
    const epoch = generation()
    if (
      session.phase.kind !== 'configuring' ||
      debuggerConfigurationFlight(session.phase) === epoch
    )
      return
    if (!isConfigured() && draft.requiresPasscode && !draft.peerTrusted && !isPeerConfirmed()) {
      commit(state => {
        state.error =
          'Confirm that the connected address belongs to Minecraft before sending the passcode.'
      })
      return
    }
    if (!draft.target) {
      commit(state => {
        state.error = 'Choose the script pack to debug.'
      })
      return
    }
    session = beginDebuggerConfigurationFlight(session, epoch)
    commitSession(state => {
      state.error = ''
    })
    try {
      const sessionId = currentSessionId()!
      if (!isConfigured()) {
        await send({
          type: 'configure',
          sessionId,
          targetModuleUuid: draft.target,
          passcode: draft.passcode || null,
          confirmedPeerAddress: isPeerConfirmed() ? draft.peerAddress : null
        })
      }
      if (!isCurrent(epoch)) return
      session = markDebuggerConfigured(session)
      commitSession(state => {
        state.passcode = ''
      })
      await loadSources()
      if (!isCurrent(epoch)) return
      await syncAllBreakpoints()
      if (draft.pauseOnExceptions)
        await send({ type: 'setPauseOnExceptions', sessionId, enabled: true })
      await command('resume')
      if (!isCurrent(epoch)) return
      session = enterDebuggerRunning(session)
      commitSession(state => {
        state.error = ''
      })
      const name =
        draft.plugins.find(plugin => sameUuid(plugin.moduleUuid, draft.target))?.name ??
        'script pack'
      log('system', `Connected to ${name} in Minecraft (${draft.peerAddress}).`)
      void poll(epoch)
    } catch (e) {
      fail(epoch, e)
      if (await disconnected(epoch)) waitAgain()
    } finally {
      if (debuggerConfigurationFlight(session.phase) === epoch) {
        session = finishDebuggerConfigurationFlight(session, epoch)
        commitSession()
      }
    }
  }
  async function onAttached(response: Attached, epoch: number) {
    if (!isCurrent(epoch) || session.gate.disposed) {
      await send({ type: 'detach', sessionId: response.sessionId })
      return
    }
    session = beginDebuggerConfigure(session, response.sessionId, response.configured ?? false)
    commitSession(state => {
      state.plugins = response.plugins ?? []
      state.requiresPasscode = response.requiresPasscode ?? false
      state.peerAddress = response.peerAddress ?? ''
      state.peerTrusted = response.loopback ?? false
      state.link = null
      state.loadedPacks = null
      state.needsRejoin = false
      // The connection already debugs this pack, and can't change it.
      if (response.targetModuleUuid) state.target = response.targetModuleUuid
    })
    let matching = draft.plugins.filter(
      plugin => !draft.modules.length || moduleOf(draft.modules, plugin.moduleUuid)
    )
    if (anyPack && !matching.length) matching = draft.plugins
    if (!matching.some(plugin => sameUuid(plugin.moduleUuid, draft.target))) {
      // The chosen module may be loaded under the UUID of an export.
      const chosen = moduleOf(draft.modules, draft.target)
      const loaded = matching.filter(plugin => chosen && moduleOf([chosen], plugin.moduleUuid))
      const only = [loaded, matching].find(plugins => plugins.length === 1)?.[0]
      commit(state => {
        state.target = only?.moduleUuid ?? ''
      })
    }
    if (draft.modules.length && !matching.length) {
      const loaded = draft.plugins.map(plugin => plugin.name).join(', ')
      commit(state => {
        state.error = loaded
          ? `Minecraft has ${loaded} loaded, but not this project’s script pack. Enable the compiled behavior pack in your world, then start debugging again.`
          : 'Minecraft has no script packs loaded. Enable the compiled behavior pack in your world, then start debugging again.'
      })
      await dispose()
      return
    }
    if (isConfigured() || (draft.target && !draft.requiresPasscode)) await configure()
  }
  /** Whether a failure in listen mode came from Minecraft disconnecting. */
  async function disconnected(epoch: number) {
    const sessionId = currentSessionId()
    if (draft.mode !== 'listen' || !sessionId || !isCurrent(epoch)) return false
    try {
      const response = (await send({ type: 'poll', sessionId, waitMs: 0 })) as {
        connected: boolean
      }
      return isCurrent(epoch) && !response.connected
    } catch {
      return false
    }
  }
  /** The UUIDs of the module to debug; none stand for any script pack. */
  function targetUuids() {
    const chosen = moduleOf(draft.modules, draft.target)
    if (chosen) return chosen.moduleUuids
    if (anyPack) return [draft.target]
    return draft.modules.flatMap(module => module.moduleUuids)
  }
  const joinRequest = (sessionId: string | null): DebuggerRequest => ({
    type: 'join',
    sessionId,
    targetModuleUuids: targetUuids(),
    remote: draft.bindHost === '0.0.0.0',
    rejoin: false
  })
  /** Follow the same session once Minecraft connects again; breakpoints and watches stay. */
  function waitAgain() {
    const sessionId = currentSessionId()
    if (!sessionId) return
    const epoch = session.gate.bump()
    execution++
    clearTimeout(timer)
    session = beginDebuggerListen(session, sessionId)
    commitSession(state => {
      state.stopReason = ''
      state.mappingCount = 0
      state.verified = {}
      state.breakpointMessages = {}
    })
    clearPausedState()
    void waitForMinecraft(epoch)
  }
  /** The user debugs what Minecraft has loaded, though Salp doesn't recognize it. */
  let anyPack = false
  function debugLoadedPack(moduleUuid: string) {
    if (!read().loadedPacks?.some(pack => pack.moduleUuid === moduleUuid)) return
    anyPack = true
    commit(state => {
      state.target = moduleUuid
    })
  }
  /** The user lets the world be joined again, so its next connection debugs this pack. */
  let rejoin = false
  function rejoinWorld() {
    if (!read().needsRejoin) return
    rejoin = true
    commit(state => {
      state.needsRejoin = false
    })
  }
  async function waitForMinecraft(epoch: number) {
    const request = { ...joinRequest(currentSessionId()), rejoin }
    rejoin = false
    try {
      const response = (await send(request)) as Attached | Waiting
      if (!isCurrent(epoch)) return
      await onJoined(response, epoch)
    } catch (e) {
      if (isCurrent(epoch)) {
        fail(epoch, e)
        await dispose()
      }
    }
  }
  async function onJoined(response: Attached | Waiting, epoch: number) {
    if (session.phase.kind !== 'listening')
      session = beginDebuggerListen(session, response.sessionId)
    if (response.type === 'attached') {
      session = beginDebuggerConnect(session, response.sessionId)
      commitSession()
      await onAttached(response, epoch)
      return
    }
    commitSession(state => {
      state.link = response.link
      state.loadedPacks = response.loadedPacks
      state.needsRejoin = response.needsRejoin && !rejoin
    })
    timer = setTimeout(() => void waitForMinecraft(epoch), 50)
  }
  function validateSettings() {
    const value = Number(draft.port)
    if (draft.mode === 'attach' && (!Number.isInteger(value) || value < 1 || value > 65535))
      throw new Error('Choose a port between 1 and 65535.')
    if (
      draft.mode === 'listen' &&
      draft.bindHost === '0.0.0.0' &&
      (draft.connectHost.trim() ? isLoopback(draft.connectHost) : !draft.lanAddress)
    ) {
      throw new Error(
        'Enter this computer’s network address (for example 192.168.1.20) so Minecraft can reach Salp.'
      )
    }
    if (draft.mode === 'attach' && !draft.host.trim())
      throw new Error('Enter the address of the computer running Minecraft.')
  }
  async function start() {
    await dispose()
    const epoch = session.gate.bump()
    commit(state => {
      state.error = ''
    })
    commit(state => {
      state.warnings = []
    })
    try {
      validateSettings()
      if (draft.buildFirst) {
        session = beginDebuggerBuild(session)
        commitSession(state => {
          state.lastBuildFailed = false
        })
        try {
          await context.build()
        } catch (e) {
          commit(state => {
            state.lastBuildFailed = true
          })
          throw e
        }
      }
      if (!isCurrent(epoch)) return
      await refreshProject()
      if (!isCurrent(epoch)) return
      if (!draft.modules.length)
        throw new Error(
          'This project has no script module. Add a "script" module to your behavior pack manifest first.'
        )
      if (draft.mode === 'attach') {
        const response = (await send({
          type: 'attach',
          host: draft.host.trim(),
          port: Number(draft.port),
          targetModuleUuid: draft.target || null,
          passcode: null
        })) as Attached
        if (!isCurrent(epoch) || session.gate.disposed) {
          await send({ type: 'detach', sessionId: response.sessionId })
          return
        }
        session = beginDebuggerConnect(session, response.sessionId)
        commitSession()
        await onAttached(response, epoch)
      } else {
        const response = (await send(joinRequest(null))) as Attached | Waiting
        if (!isCurrent(epoch)) {
          await send({ type: 'detach', sessionId: response.sessionId })
          return
        }
        await onJoined(response, epoch)
      }
    } catch (e) {
      if (isCurrent(epoch)) {
        fail(epoch, e)
        await dispose()
      }
    }
  }
  /**
   * Ends the session. Breakpoints, console and watches survive for the next run, and a game that
   * connected to Salp stays connected for live reload.
   */
  async function dispose() {
    const id = currentSessionId()
    session = resetDebuggerSession(session)
    // Consent is for the session that asked, not the next one.
    rejoin = false
    anyPack = false
    execution++
    clearTimeout(timer)
    commitSession(state => {
      // Back from what Minecraft had loaded to the project's own module.
      if (state.modules.length) state.target = ownTarget()
      state.peerAddress = ''
      state.peerTrusted = false
      state.link = null
      state.loadedPacks = null
      state.needsRejoin = false
      state.passcode = ''
      state.plugins = []
      state.requiresPasscode = false
      state.mappingCount = 0
      state.stopReason = ''
      state.verified = {}
      state.breakpointMessages = {}
    })
    clearPausedState()
    if (id) {
      try {
        await send({ type: 'detach', sessionId: id })
      } catch (e) {
        commit(state => {
          state.error = errorMessage(e)
        })
      }
    }
  }

  async function control(action: 'continue' | 'pause' | 'next' | 'stepIn' | 'stepOut') {
    if (action === 'pause' ? currentStatus() !== 'running' : currentStatus() !== 'paused') return
    const epoch = generation()
    const run = ++execution
    // Keep the inspection state until Minecraft accepts the request, so a
    // rejected command can restore the pause without losing its controls.
    if (action !== 'pause') {
      session = enterDebuggerRunning(session)
      commitSession()
    }
    try {
      await command(action, { threadId: draft.thread })
      if (!isCurrent(epoch) || run !== execution) return
      if (action !== 'pause') {
        commit(state => {
          state.stopReason = ''
        })
        if (action === 'continue') clearPausedState()
        else
          commit(state => {
            state.sourcePath = null
          })
      }
    } catch (e) {
      if (isCurrent(epoch) && run === execution) {
        if (action !== 'pause') {
          session = enterDebuggerPaused(session)
          commitSession()
          // What was still being read about this pause was dropped.
          if (stackPending) void readStack(epoch)
          else if (draft.selectedFrame)
            void selectFrame(draft.selectedFrame, draft.sourcePath === null).catch(() => {})
        }
        fail(epoch, e)
      }
    }
  }
  const pause = () => control('pause')
  const continueExecution = () => control('continue')
  async function runMinecraftCommand(text: string) {
    const id = currentSessionId()
    if (!id || !isConfigured()) throw new Error('Connect to Minecraft to run commands')
    await send({ type: 'runCommand', sessionId: id, command: text })
  }
  /** Load scripts again because the user asked; {@link onReload} hears when it ran. */
  const reloadScripts = () => reloadMinecraft('reload')
  /** Everything the packs contain. Minecraft leaves the world and opens it again. */
  const reloadWorld = () => reloadMinecraft('reload all')
  async function reloadMinecraft(command: 'reload' | 'reload all') {
    const epoch = generation()
    try {
      if (currentStatus() === 'paused') await control('continue')
      if (currentStatus() !== 'running' || !isCurrent(epoch)) return
      await runMinecraftCommand(command)
    } catch (e) {
      fail(epoch, e)
    }
  }
  /** Maps and breakpoints belong to the scripts Minecraft runs, so they change only when those do. */
  async function onReload({ reload, state }: ReloadEvent, epoch: number) {
    if (state === 'held') {
      log('system', 'Scripts are paused. Minecraft reloads once you continue.')
      return
    }
    if (state === 'needed') {
      log('system', 'Build finished. Reload Minecraft to use the new scripts.')
      return
    }
    if (state === 'waiting') {
      log(
        'warn',
        'Return to Minecraft and the world reloads. If it doesn’t, type /reload all in chat.'
      )
      return
    }
    if (reload === 'packs') {
      log('system', 'Reloading the world. Debugging goes on once it is open again.')
      return
    }
    try {
      await loadSources()
      if (!isCurrent(epoch)) return
      await syncAllBreakpoints()
      if (isCurrent(epoch))
        log(
          'system',
          state === 'ran' ? 'Reloaded scripts in Minecraft.' : 'Sent /reload to Minecraft.'
        )
    } catch (e) {
      fail(epoch, e)
    }
  }
  /** Runs console input: `/command` goes to Minecraft, anything else is evaluated in the paused frame. */
  async function submitConsole(input: string) {
    const text = input.trim()
    if (!text) return
    commit(state => {
      state.history = [...draft.history.filter(entry => entry !== text).slice(-49), text]
    })
    log('input', text)
    try {
      if (text.startsWith('/')) {
        await runMinecraftCommand(text)
        return
      }
      if (currentStatus() !== 'paused') {
        log(
          'system',
          'Expressions are evaluated while paused. Start with / to run a Minecraft command.'
        )
        return
      }
      const result = await evaluate(text)
      log('result', result.value)
      void refreshWatches()
    } catch (e) {
      log('error', errorMessage(e))
    }
  }
  /** Builds reload connected games on this computer; say so for others, which they can't. */
  function onBuildSucceeded() {
    if (!phaseAllows(session.phase.kind, ['running', 'paused'] as const)) return
    if (draft.mode === 'listen' && draft.peerTrusted) return
    log('system', 'Build finished. Reload scripts in Minecraft once it has the new pack.')
  }
  async function openLocation(path: string, line: number, column = 1) {
    try {
      await openFile(path, line, column)
    } catch (e) {
      commit(state => {
        state.error = errorMessage(e)
      })
    }
  }

  return {
    snapshot,
    applyState,
    configureSettings,
    applyConfiguration,
    setWatches,
    inspectionRevision: () => read().inspectionVersion,
    // settings
    mode: () => read().mode,
    host: () => read().host,
    port: () => read().port,
    buildFirst: () => read().buildFirst,
    connectHost: () => read().connectHost,
    bindHost: () => read().bindHost,
    pauseOnExceptions: () => read().pauseOnExceptions,
    breakpointsActive: () => read().breakpointsActive,
    lanAddress: () => read().lanAddress,
    remoteCommand,
    listenCommand,
    // session (projections from phase)
    available: () => read().available,
    status: () => read().status,
    statusLabel,
    connected,
    sessionId: () => read().sessionId,
    error: () => read().error,
    warnings: () => read().warnings,
    modules: () => read().modules,
    plugins: () => read().plugins,
    target: () => read().target,
    passcode: () => read().passcode,
    requiresPasscode: () => read().requiresPasscode,
    peerAddress: () => read().peerAddress,
    peerTrusted: () => read().peerTrusted,
    peerConfirmed: () => read().peerConfirmed,
    configurationBusy: () => read().configurationBusy,
    configured: () => read().configured,
    link: () => read().link,
    loadedPacks: () => read().loadedPacks,
    needsRejoin: () => read().needsRejoin,
    mappingCount: () => read().mappingCount,
    lastBuildFailed: () => read().lastBuildFailed,
    // paused state
    thread: () => read().thread,
    frames: () => read().frames,
    selectedFrame: () => read().selectedFrame,
    sourcePath: () => read().sourcePath,
    scopes: () => read().scopes,
    inspecting: () => read().inspecting,
    children: () => read().children,
    childErrors: () => read().childErrors,
    watches: () => read().watches,
    watchResults: () => read().watchResults,
    // breakpoints & console
    breakpoints: () => read().breakpoints,
    verified: () => read().verified,
    breakpointMessages: () => read().breakpointMessages,
    output: () => read().output,
    history: () => read().history,
    // operations — session lifecycle: start / configure / dispose (+ pause / continue)
    start,
    configure,
    dispose,
    pause,
    continue: continueExecution,
    refreshProject,
    revealOutput,
    control,
    selectFrame,
    loadChildren,
    evaluate,
    addWatch,
    removeWatch,
    setBreakpoints,
    toggleBreakpoint,
    clearBreakpoints,
    submitConsole,
    reloadScripts,
    reloadWorld,
    rejoinWorld,
    debugLoadedPack,
    onBuildSucceeded,
    openLocation,
    clearConsole,
    log,
    /** Tear down the gate and end any active session (host unmount). */
    destroy: () => {
      // The gate goes last: without a phase, `dispose` wouldn't know what to detach.
      void dispose()
      session = disposeDebuggerSession(session)
    }
  }
}
export type ScriptDebugger = ReturnType<typeof createScriptDebugger>
const scriptDebuggerKey = createContext<ScriptDebugger | null>(null, 'scriptDebugger')
export function useScriptDebugger(): ScriptDebugger | null {
  return getOwner() ? (getContext(scriptDebuggerKey) ?? null) : null
}

const SETTINGS_KEY = 'salp-script-debugger-connection'
const breakpointsKey = (root: string) => `salp-script-debugger-breakpoints:${root}`

/**
 * Restores connection preferences and watches. Passcodes are never stored, nor that Minecraft runs
 * on another device: opening Performance would let the network connect without anyone asking.
 */
export function persistDebuggerSettings(
  session: ScriptDebugger,
  storage: PersistentStorage | null = browserStorage()
) {
  const value = readStored(storage, SETTINGS_KEY)
  if (value) {
    try {
      const saved = JSON.parse(value)
      const patch: Parameters<typeof session.configureSettings>[0] = {}
      if (saved.mode === 'listen' || saved.mode === 'attach') patch.mode = saved.mode
      if (typeof saved.host === 'string') patch.host = saved.host
      if (typeof saved.connectHost === 'string') patch.connectHost = saved.connectHost
      if (Number.isInteger(saved.port) && saved.port > 0 && saved.port <= 65535)
        patch.port = saved.port
      for (const key of ['buildFirst', 'pauseOnExceptions'] as const) {
        if (typeof saved[key] === 'boolean') patch[key] = saved[key]
      }
      session.configureSettings(patch)
      if (Array.isArray(saved.watches)) {
        session.setWatches(
          saved.watches.filter((watch: unknown) => typeof watch === 'string').slice(0, 50)
        )
      }
    } catch {
      /* Invalid stored settings use defaults. */
    }
  }
  createEffect(
    () => ({
      mode: session.mode(),
      host: session.host(),
      port: Number(session.port()),
      buildFirst: session.buildFirst(),
      connectHost: session.connectHost(),
      pauseOnExceptions: session.pauseOnExceptions(),
      watches: session.watches()
    }),
    value => writeStored(storage, SETTINGS_KEY, JSON.stringify(value))
  )
}
function readBreakpoints(
  storage: PersistentStorage | null,
  root: string
): Record<string, number[]> {
  try {
    const parsed = JSON.parse(readStored(storage, breakpointsKey(root)) ?? '{}') as Record<
      string,
      unknown
    >
    return Object.fromEntries(
      Object.entries(parsed)
        .map(
          ([path, lines]) =>
            [
              path,
              Array.isArray(lines) ? lines.filter(line => Number.isInteger(line) && line > 0) : []
            ] as const
        )
        .filter(([, lines]) => lines.length)
    )
  } catch {
    return {}
  }
}

export function provideScriptDebugger(
  native: Accessor<boolean>,
  project: Accessor<unknown>,
  openFile: OpenFile,
  context: SetupContext
) {
  const storage = browserStorage()
  const session = createScriptDebugger(
    async request => {
      if (!native()) throw new Error('Script debugging requires Salp Desktop')
      const { tauriServiceRequest } = await import('@salpland/ide-runtime/desktop')
      return tauriServiceRequest({ domain: 'debugger', request })
    },
    openFile,
    context
  )
  session.available = native
  persistDebuggerSettings(session, storage)
  setContext(scriptDebuggerKey, session)
  let root: string | null = null
  createEffect(
    () => ({ next: context.project()?.rootPath ?? null, native: native(), project: project() }),
    ({ next, native, project }) => {
      void session.dispose()
      root = next
      session.applyState({
        breakpoints: next ? readBreakpoints(storage, next) : {},
        modules: [],
        error: ''
      })
      if (native && project)
        void session
          .refreshProject()
          .catch(cause => session.applyState({ error: errorMessage(cause) }))
    }
  )
  createEffect(session.breakpoints, value => {
    if (root) writeStored(storage, breakpointsKey(root), JSON.stringify(value))
  })
  onCleanup(session.destroy)
  return session
}

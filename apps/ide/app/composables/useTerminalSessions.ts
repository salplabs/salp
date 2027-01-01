import { createEffect, createSignal, onCleanup, type Accessor } from '@solidjs/signals'
import type {
  NativeTerminalEvent,
  NativeTerminalSession,
  OpenedProject
} from '@salplabs/ide-runtime/browser/shell'
import {
  assertPhase,
  createGenerationGate,
  phaseAllows,
  type GenerationGate
} from '@salplabs/task-queue'

type TerminalSessionState = 'starting' | 'running' | 'exited' | 'error'
export type TerminalSessionTab = {
  id: string
  label: string
  shell: string
  cwd: string
  output: string
  /** Characters dropped before `output`; `outputStart + output.length` only grows. */ outputStart: number
  state: TerminalSessionState
  error: string | null
}
const MAX_OUTPUT_LENGTH = 1024 * 1024

/** Private terminal controller phase. Callers never see tokens — createSession/withOpen own begin/finish. */

type TerminalControllerPhase = 'idle' | 'opening' | 'ready' | 'disposed'
type TerminalControllerState = { phase: TerminalControllerPhase; gate: GenerationGate }

function initialTerminalController(): TerminalControllerState {
  return { phase: 'idle', gate: createGenerationGate() }
}

function beginTerminalOpen(state: TerminalControllerState): {
  state: TerminalControllerState
  token: number
} {
  assertPhase(state.phase, ['idle', 'ready'] as const, 'open-session')
  // Capture the current generation without bumping so in-flight open stays current
  // until dispose/reset retires it.
  const token = state.gate.generation
  return { state: { phase: 'opening', gate: state.gate }, token }
}

function finishTerminalOpen(
  state: TerminalControllerState,
  token: number
): TerminalControllerState {
  if (!state.gate.isCurrent(token)) return state
  assertPhase(state.phase, ['opening'] as const, 'finish-open')
  return { phase: 'ready', gate: state.gate }
}

function disposeTerminalController(state: TerminalControllerState): TerminalControllerState {
  state.gate.dispose()
  return { phase: 'disposed', gate: state.gate }
}

function resetTerminalController(state: TerminalControllerState): TerminalControllerState {
  assertPhase(state.phase, ['idle', 'ready', 'opening', 'disposed'] as const, 'reset')
  // Project switches need a live gate; dispose() is permanent so allocate a fresh one.
  return { phase: 'idle', gate: createGenerationGate(state.gate.generation + 1) }
}

function terminalControllerAcceptsWork(state: TerminalControllerState): boolean {
  return phaseAllows(state.phase, ['idle', 'ready'] as const) && !state.gate.disposed
}

function transitionSessionState(
  current: TerminalSessionState,
  next: TerminalSessionState,
  event: string
): TerminalSessionState {
  switch (next) {
    case 'starting':
      assertPhase(current, ['starting'] as const, event)
      break
    case 'running':
      assertPhase(current, ['starting', 'running'] as const, event)
      break
    case 'exited':
      assertPhase(current, ['starting', 'running', 'error'] as const, event)
      break
    case 'error':
      assertPhase(current, ['starting', 'running', 'error'] as const, event)
      break
  }
  return next
}

/** Names may change without replacing the project that owns the native shell. */
function sameProjectOwner(previous: OpenedProject | null, next: OpenedProject | null): boolean {
  return (
    previous === next ||
    Boolean(
      previous &&
      next &&
      previous.id === next.id &&
      previous.fs === next.fs &&
      previous.session === next.session &&
      previous.origin === next.origin &&
      previous.locationKey === next.locationKey
    )
  )
}

/** Terminal commands own immediate session membership; Solid publishes immutable rows. */
export function useTerminalSessions(options: {
  project: Accessor<OpenedProject | null>
  currentProject?: () => OpenedProject | null
  subscribeProjectChange?: (
    listener: (previous: OpenedProject | null, next: OpenedProject | null) => void
  ) => () => void
}) {
  const [sessions, setSessions] = createSignal<TerminalSessionTab[]>([])
  const [activeSessionId, setActiveSessionId] = createSignal<string | null>(null)
  const [creating, setCreating] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const nativeSessions = new Map<string, NativeTerminalSession>()
  let currentSessions: TerminalSessionTab[] = [],
    selected: string | null = null
  let controller: TerminalControllerState = initialTerminalController()
  const currentProject = options.currentProject ?? options.project
  const publishSessions = (next: TerminalSessionTab[]) => {
    currentSessions = next
    setSessions(next)
  }
  const select = (id: string | null) => {
    selected = id
    setActiveSessionId(id)
  }
  const currentSession = () => currentSessions.find(session => session.id === selected) ?? null
  const updateSession = (
    id: string,
    update: (session: TerminalSessionTab) => TerminalSessionTab
  ) => {
    publishSessions(currentSessions.map(session => (session.id === id ? update(session) : session)))
  }
  /**
   * The cwd probe marker can be split across stdout chunks. Showing half of it and then stripping it
   * later would shift the output offsets xterm has already consumed, so the tail is held back instead.
   */
  const pendingTails = new Map<string, string>()
  const MARKER_START = '__SALP_CWD__'
  function holdBackTail(text: string): number {
    const open = text.lastIndexOf(MARKER_START)
    if (open >= 0) return open
    for (let length = Math.min(MARKER_START.length - 1, text.length); length > 0; length--)
      if (MARKER_START.startsWith(text.slice(-length))) return text.length - length
    return text.length
  }
  function appendOutput(id: string, data: string, flush = false) {
    if (!nativeSessions.has(id)) return
    const marker = /__SALP_CWD__([\s\S]*?)__SALP_CWD_END__\r?\n?/g
    let text = (pendingTails.get(id) ?? '') + data,
      cwd: string | null = null,
      match: RegExpExecArray | null
    while ((match = marker.exec(text))) if (match[1]) cwd = match[1].trim()
    text = text.replace(marker, '')
    const keep = flush ? text.length : holdBackTail(text)
    pendingTails.set(id, text.slice(keep))
    text = text.slice(0, keep)
    if (!text && cwd === null) return
    updateSession(id, session => {
      const output = `${session.output}${text}`,
        kept = output.slice(-MAX_OUTPUT_LENGTH)
      return {
        ...session,
        cwd: cwd ?? session.cwd,
        output: kept,
        outputStart: session.outputStart + output.length - kept.length
      }
    })
  }
  // The shell can emit before createSession registers it; replay those events instead of dropping them.
  const earlyEvents = new Map<string, NativeTerminalEvent[]>()
  function onEvent(event: NativeTerminalEvent) {
    if (!nativeSessions.has(event.sessionId)) {
      earlyEvents.set(event.sessionId, [...(earlyEvents.get(event.sessionId) ?? []), event])
      return
    }
    if (event.kind === 'output') appendOutput(event.sessionId, event.data ?? '')
    else {
      updateSession(event.sessionId, session => ({
        ...session,
        state: transitionSessionState(session.state, 'exited', 'process-exit')
      }))
      appendOutput(
        event.sessionId,
        `\n[process exited${event.exitCode == null ? '' : ` with code ${event.exitCode}`}]\n`,
        true
      )
    }
  }
  /** Open owns the controller token — callers never hold generation across await. */
  async function withOpen<T>(
    project: NonNullable<ReturnType<typeof currentProject>>,
    work: (isCurrent: () => boolean) => Promise<T>
  ): Promise<T | null> {
    if (!terminalControllerAcceptsWork(controller)) return null
    const opened = beginTerminalOpen(controller)
    controller = opened.state
    setCreating(true)
    setError(null)
    const isCurrent = () =>
      controller.gate.isCurrent(opened.token) && sameProjectOwner(project, currentProject())
    try {
      return await work(isCurrent)
    } finally {
      if (controller.gate.isCurrent(opened.token) && controller.phase === 'opening') {
        controller = finishTerminalOpen(controller, opened.token)
        setCreating(false)
      }
    }
  }

  async function createSession() {
    const project = currentProject()
    if (!project || project.origin !== 'native') return null
    return withOpen(project, async isCurrent => {
      try {
        const { openNativeTerminalSession } = await import('@salplabs/ide-runtime/desktop')
        if (!isCurrent()) return null
        const native = await openNativeTerminalSession(project.locationKey, onEvent)
        if (!isCurrent()) {
          await native.close()
          return null
        }
        const session: TerminalSessionTab = {
          id: native.sessionId,
          label: `Terminal ${currentSessions.length + 1}`,
          shell: native.shell,
          cwd: native.cwd,
          output: '',
          outputStart: 0,
          state: transitionSessionState('starting', 'running', 'session-open'),
          error: null
        }
        nativeSessions.set(session.id, native)
        publishSessions([...currentSessions, session])
        select(session.id)
        for (const event of earlyEvents.get(session.id) ?? []) onEvent(event)
        earlyEvents.delete(session.id)
        return session
      } catch (cause) {
        if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause))
        return null
      }
    })
  }
  const ensureSession = async () => currentSession() ?? (await createSession())
  const selectSession = (id: string) => {
    if (currentSessions.some(session => session.id === id)) select(id)
  }
  function renameSession(id: string, label: string) {
    const next = label.trim()
    if (next) updateSession(id, session => ({ ...session, label: next }))
  }
  const clearSession = (id: string) =>
    updateSession(id, session => ({
      ...session,
      output: '',
      outputStart: session.outputStart + session.output.length
    }))
  async function closeSession(id: string) {
    const native = nativeSessions.get(id)
    nativeSessions.delete(id)
    pendingTails.delete(id)
    earlyEvents.delete(id)
    if (native) await native.close()
    const index = currentSessions.findIndex(session => session.id === id)
    if (index < 0) return
    const next = currentSessions.filter(session => session.id !== id)
    publishSessions(next)
    if (selected === id) select(next[Math.min(index, next.length - 1)]?.id ?? null)
  }
  /** Write bytes straight to the native shell stdin (no local `$` echo). */
  async function writeRaw(input: string) {
    const session = currentSession()
    const native = session ? nativeSessions.get(session.id) : null
    if (!session || !native || session.state !== 'running' || !input) return
    try {
      await native.write(input)
    } catch (cause) {
      if (!nativeSessions.has(session.id)) return
      const message = cause instanceof Error ? cause.message : String(cause)
      updateSession(session.id, current => ({
        ...current,
        state: transitionSessionState(current.state, 'error', 'write-error'),
        error: message
      }))
      appendOutput(session.id, `[terminal error] ${message}\n`)
    }
  }
  /** Ctrl+C: the host signals what the shell is running; a pipe-backed shell has no PTY to do it. */
  async function interruptSession() {
    const session = currentSession()
    const native = session ? nativeSessions.get(session.id) : null
    if (!session || !native || session.state !== 'running') return
    try {
      await native.interrupt()
    } catch (cause) {
      if (!nativeSessions.has(session.id)) return
      appendOutput(
        session.id,
        `[terminal error] ${cause instanceof Error ? cause.message : String(cause)}\n`
      )
    }
  }
  async function sendCommand(command: string) {
    const session = currentSession(),
      input = command.trim()
    const native = session ? nativeSessions.get(session.id) : null
    if (!session || !native || session.state !== 'running' || !input) return
    appendOutput(session.id, `$ ${input}\n`)
    try {
      await native.write(`${input}\n${native.cwdProbe}\n`)
    } catch (cause) {
      if (!nativeSessions.has(session.id)) return
      const message = cause instanceof Error ? cause.message : String(cause)
      updateSession(session.id, session => ({
        ...session,
        state: transitionSessionState(session.state, 'error', 'command-error'),
        error: message
      }))
      appendOutput(session.id, `[terminal error] ${message}\n`)
    }
  }
  async function disposeSessions(markDisposed = false) {
    controller = markDisposed
      ? disposeTerminalController(controller)
      : resetTerminalController(controller)
    const open = [...nativeSessions.values()]
    nativeSessions.clear()
    pendingTails.clear()
    earlyEvents.clear()
    publishSessions([])
    select(null)
    setCreating(false)
    await Promise.all(open.map(session => session.close().catch(() => undefined)))
  }
  function onProjectChange(previous: OpenedProject | null, next: OpenedProject | null) {
    if (sameProjectOwner(previous, next)) return
    void disposeSessions()
  }
  const stopProject = options.subscribeProjectChange?.(onProjectChange)
  createEffect(options.project, (next, previous) => {
    if (previous !== undefined && !stopProject) onProjectChange(previous, next)
  })
  onCleanup(() => {
    stopProject?.()
    void disposeSessions(true)
  })
  return {
    sessions,
    activeSessionId,
    creating,
    error,
    createSession,
    ensureSession,
    selectSession,
    renameSession,
    clearSession,
    closeSession,
    sendCommand,
    writeRaw,
    interruptSession,
    disposeSessions
  }
}

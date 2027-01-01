import { createSignal, onCleanup } from '@solidjs/signals'
import type {
  NativeTerminalEvent,
  NativeTerminalSession
} from '@salplabs/ide-runtime/browser/shell'
import { assertPhase } from '@salplabs/task-queue'
import { Cell } from '~/shared/cell'
import type { ProjectSelection } from '~/project/projectOperation'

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

/** Terminal commands own immediate session membership; Solid publishes immutable rows. */
export function useTerminalSessions({ projectNow, subscribeProjectChange }: ProjectSelection) {
  const [sessions, setSessions] = createSignal<TerminalSessionTab[]>([])
  const [activeSessionId, setActiveSessionId] = createSignal<string | null>(null)
  const creating = new Cell(false)
  let lifetime: object | null = {}
  const [error, setError] = createSignal<string | null>(null)
  const nativeSessions = new Map<string, NativeTerminalSession>()
  let currentSessions: TerminalSessionTab[] = [],
    selected: string | null = null
  const publishSessions = (next: TerminalSessionTab[]) => {
    currentSessions = next
    setSessions(next)
  }
  const select = (id: string | null) => {
    selected = id
    setActiveSessionId(id)
  }
  const sessionNow = () => currentSessions.find(session => session.id === selected) ?? null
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
  function onEvent(event: NativeTerminalEvent) {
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
  async function createSession() {
    const project = projectNow()
    const owner = lifetime
    if (!project || project.origin !== 'native' || !owner || creating.now) return null
    const isCurrent = () => lifetime === owner
    creating.set(true)
    setError(null)
    try {
      const { openNativeTerminalSession } = await import('@salplabs/ide-runtime/desktop')
      if (!isCurrent()) return null
      // The shell may send output before open returns. Only this open can replay it.
      const early: NativeTerminalEvent[] = []
      let registered: NativeTerminalSession | null = null
      const native = await openNativeTerminalSession(project.locationKey, event => {
        if (!isCurrent()) return
        if (!registered) early.push(event)
        else if (nativeSessions.get(event.sessionId) === registered) onEvent(event)
      })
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
      registered = native
      for (const event of early) if (event.sessionId === session.id) onEvent(event)
      early.length = 0
      return session
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause))
      return null
    } finally {
      if (isCurrent()) creating.set(false)
    }
  }
  const ensureSession = async () => sessionNow() ?? (await createSession())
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
    if (native) {
      const owner = lifetime
      await native.close()
      if (owner !== lifetime || nativeSessions.has(id)) return
    }
    const index = currentSessions.findIndex(session => session.id === id)
    if (index < 0) return
    const next = currentSessions.filter(session => session.id !== id)
    publishSessions(next)
    if (selected === id) select(next[Math.min(index, next.length - 1)]?.id ?? null)
  }
  async function write(input: string, command: boolean) {
    const session = sessionNow()
    const native = session ? nativeSessions.get(session.id) : null
    if (!session || !native || session.state !== 'running' || !input) return
    if (command) appendOutput(session.id, `$ ${input}\n`)
    try {
      await native.write(command ? `${input}\n${native.cwdProbe}\n` : input)
    } catch (cause) {
      if (nativeSessions.get(session.id) !== native) return
      if (currentSessions.find(row => row.id === session.id)?.state === 'exited') return
      const message = cause instanceof Error ? cause.message : String(cause)
      updateSession(session.id, current => ({
        ...current,
        state: transitionSessionState(
          current.state,
          'error',
          command ? 'command-error' : 'write-error'
        ),
        error: message
      }))
      appendOutput(session.id, `[terminal error] ${message}\n`)
    }
  }
  /** Ctrl+C: the host signals what the shell is running; a pipe-backed shell has no PTY to do it. */
  async function interruptSession() {
    const session = sessionNow()
    const native = session ? nativeSessions.get(session.id) : null
    if (!session || !native || session.state !== 'running') return
    try {
      await native.interrupt()
    } catch (cause) {
      if (nativeSessions.get(session.id) !== native) return
      appendOutput(
        session.id,
        `[terminal error] ${cause instanceof Error ? cause.message : String(cause)}\n`
      )
    }
  }
  async function disposeSessions(markDisposed = false) {
    lifetime = markDisposed || !lifetime ? null : {}
    const open = [...nativeSessions.values()]
    nativeSessions.clear()
    pendingTails.clear()
    publishSessions([])
    select(null)
    creating.set(false)
    await Promise.all(open.map(session => session.close().catch(() => undefined)))
  }
  onCleanup(subscribeProjectChange(() => void disposeSessions()))
  onCleanup(() => void disposeSessions(true))
  return {
    sessions,
    activeSessionId,
    creating: () => creating.value,
    error,
    createSession,
    ensureSession,
    selectSession,
    renameSession,
    clearSession,
    closeSession,
    sendCommand: (command: string) => write(command.trim(), true),
    writeRaw: (input: string) => write(input, false),
    interruptSession,
    disposeSessions
  }
}

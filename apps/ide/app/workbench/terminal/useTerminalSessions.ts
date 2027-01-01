import { createSignal, onCleanup } from '@solidjs/signals'
import type {
  NativeTerminalEvent,
  NativeTerminalSession
} from '@salplabs/ide-runtime/browser/shell'
import { assertPhase } from '@salplabs/task-queue'
import { Cell } from '~/shared/cell'
import type { ProjectSelection } from '~/project/projectOperation'

export type TerminalSessionTab = {
  id: string
  label: string
  shell: string
  cwd: string
  output: string
  /** Characters dropped before `output`; `outputStart + output.length` only grows. */ outputStart: number
} & (
  | { state: 'running'; error: null }
  | { state: 'error'; error: string }
  | { state: 'exited'; error: string | null }
)
const MAX_OUTPUT_LENGTH = 1024 * 1024

/** Terminal commands own immediate session membership; Solid publishes immutable rows. */
export function useTerminalSessions({ projectNow, subscribeProjectChange }: ProjectSelection) {
  const [sessions, setSessions] = createSignal<TerminalSessionTab[]>([])
  const selected = new Cell<string | null>(null)
  const creating = new Cell(false)
  let lifetime: object | null = {}
  const [error, setError] = createSignal<string | null>(null)
  const nativeSessions = new Map<string, { native: NativeTerminalSession; tail: string }>()
  let currentSessions: TerminalSessionTab[] = []
  const publishSessions = (next: TerminalSessionTab[]) => {
    currentSessions = next
    setSessions(next)
  }
  const sessionNow = () => currentSessions.find(session => session.id === selected.now) ?? null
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
  const MARKER_START = '__SALP_CWD__'
  function holdBackTail(text: string): number {
    const open = text.lastIndexOf(MARKER_START)
    if (open >= 0) return open
    for (let length = Math.min(MARKER_START.length - 1, text.length); length > 0; length--)
      if (MARKER_START.startsWith(text.slice(-length))) return text.length - length
    return text.length
  }
  function appendOutput(id: string, data: string, flush = false) {
    const channel = nativeSessions.get(id)
    if (!channel) return
    const marker = /__SALP_CWD__([\s\S]*?)__SALP_CWD_END__\r?\n?/g
    let text = channel.tail + data,
      cwd: string | null = null,
      match: RegExpExecArray | null
    while ((match = marker.exec(text))) if (match[1]) cwd = match[1].trim()
    text = text.replace(marker, '')
    const keep = flush ? text.length : holdBackTail(text)
    channel.tail = text.slice(keep)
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
      updateSession(event.sessionId, session => {
        assertPhase(session.state, ['running', 'error'], 'process-exit')
        return { ...session, state: 'exited' }
      })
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
        else if (nativeSessions.get(event.sessionId)?.native === registered) onEvent(event)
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
        state: 'running',
        error: null
      }
      nativeSessions.set(session.id, { native, tail: '' })
      publishSessions([...currentSessions, session])
      selected.set(session.id)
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
    if (currentSessions.some(session => session.id === id)) selected.set(id)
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
    const native = nativeSessions.get(id)?.native
    nativeSessions.delete(id)
    if (native) {
      const owner = lifetime
      try {
        await native.close()
      } catch (cause) {
        if (owner !== lifetime || nativeSessions.has(id)) return
        // The native channel closes even on failure. Keep the output until the tab is dismissed.
        const message = cause instanceof Error ? cause.message : String(cause)
        updateSession(id, session => ({ ...session, state: 'error', error: message }))
        return
      }
      if (owner !== lifetime || nativeSessions.has(id)) return
    }
    const index = currentSessions.findIndex(session => session.id === id)
    if (index < 0) return
    const next = currentSessions.filter(session => session.id !== id)
    publishSessions(next)
    if (selected.now === id) selected.set(next[Math.min(index, next.length - 1)]?.id ?? null)
  }
  async function write(input: string, command: boolean) {
    const session = sessionNow()
    const native = session ? nativeSessions.get(session.id)?.native : null
    if (!session || !native || session.state !== 'running' || !input) return
    if (command) appendOutput(session.id, `$ ${input}\n`)
    try {
      await native.write(command ? `${input}\n${native.cwdProbe}\n` : input)
    } catch (cause) {
      if (nativeSessions.get(session.id)?.native !== native) return
      if (currentSessions.find(row => row.id === session.id)?.state === 'exited') return
      const message = cause instanceof Error ? cause.message : String(cause)
      updateSession(session.id, current => ({
        ...current,
        state: 'error',
        error: message
      }))
      appendOutput(session.id, `[terminal error] ${message}\n`)
    }
  }
  /** Ctrl+C: the host signals what the shell is running; a pipe-backed shell has no PTY to do it. */
  async function interruptSession() {
    const session = sessionNow()
    const native = session ? nativeSessions.get(session.id)?.native : null
    if (!session || !native || session.state !== 'running') return
    try {
      await native.interrupt()
    } catch (cause) {
      if (nativeSessions.get(session.id)?.native !== native) return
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
    publishSessions([])
    selected.set(null)
    creating.set(false)
    setError(null)
    await Promise.all(open.map(({ native }) => native.close().catch(() => undefined)))
  }
  onCleanup(subscribeProjectChange(() => void disposeSessions()))
  onCleanup(() => void disposeSessions(true))
  return {
    sessions,
    activeSessionId: () => selected.value,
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

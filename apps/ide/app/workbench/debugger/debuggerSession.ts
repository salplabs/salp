import type { DebuggerCommand, DebuggerRequest } from '@salplabs/ide-runtime/protocol'
import { assertPhase, createGenerationGate } from '@salplabs/task-queue'
import { createMemo } from '@solidjs/signals'
import { Cell } from '~/shared/cell'

/** What the debugger is doing. `idle` and `building` have no session with Minecraft yet. */
type DebuggerPhase =
  | { kind: 'idle' | 'building' }
  | { kind: 'listening' | 'connecting' | 'running' | 'paused'; sessionId: string }
  | Configuring

type Configuring = {
  kind: 'configuring'
  sessionId: string
  configured: boolean
  /** The user said that the connected address is Minecraft's. */
  peerConfirmed: boolean
  /** The generation that is being configured, while that runs. */
  flight: number | null
}

type DebuggerStatus = DebuggerPhase['kind']

/** The phases that can come before each one. Everything can become idle. */
const PREVIOUS: Record<Exclude<DebuggerStatus, 'idle'>, readonly DebuggerStatus[]> = {
  building: ['idle'],
  // A session listens again once Minecraft disconnected, such as to join its world again.
  listening: ['idle', 'building', 'configuring', 'running', 'paused'],
  connecting: ['idle', 'building', 'listening'],
  configuring: ['idle', 'building', 'listening', 'connecting'],
  running: ['configuring', 'paused', 'running'],
  paused: ['running', 'paused']
}

const idOf = (phase: DebuggerPhase) => ('sessionId' in phase ? phase.sessionId : null)
const configured = (phase: DebuggerPhase) =>
  phase.kind === 'configuring'
    ? phase.configured
    : phase.kind === 'running' || phase.kind === 'paused'
const busy = (phase: DebuggerPhase) => phase.kind === 'configuring' && phase.flight !== null
const confirmed = (phase: DebuggerPhase) => phase.kind === 'configuring' && phase.peerConfirmed

export type Send = (request: DebuggerRequest) => Promise<unknown>

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string')
    return error.message
  return String(error)
}

/**
 * The session with Minecraft: its phase, its commands and what went wrong. Work that waits takes the
 * `epoch` first and checks it with `isCurrent` afterwards, because the session can end meanwhile.
 */
export function createDebuggerSession(send: Send) {
  const gate = createGenerationGate()
  const phase = new Cell<DebuggerPhase>({ kind: 'idle' })
  const error = new Cell('')
  const sessionIdNow = () => idOf(phase.now)
  const configuredNow = () => configured(phase.now)

  async function command(name: DebuggerCommand, args: Record<string, unknown> = {}) {
    const sessionId = sessionIdNow()
    if (!sessionId) throw new Error('Connect to Minecraft first')
    const response = (await send({ type: 'command', sessionId, command: name, args })) as {
      value: unknown
    }
    if (sessionId !== sessionIdNow()) throw new Error('Debugger session changed')
    return response.value
  }

  return {
    send,
    command,
    read: {
      status: createMemo(() => phase.value.kind),
      sessionId: createMemo(() => idOf(phase.value)),
      configured: createMemo(() => configured(phase.value)),
      configurationBusy: createMemo(() => busy(phase.value)),
      peerConfirmed: createMemo(() => confirmed(phase.value)),
      error: () => error.value
    },
    snapshot: () => ({
      status: phase.now.kind,
      sessionId: sessionIdNow(),
      configured: configuredNow(),
      configurationBusy: busy(phase.now),
      peerConfirmed: confirmed(phase.now),
      error: error.now
    }),
    phaseNow: () => phase.now,
    sessionIdNow,
    configuredNow,
    errorNow: () => error.now,
    enter(next: DebuggerPhase) {
      if (next.kind !== 'idle') assertPhase(phase.now.kind, PREVIOUS[next.kind], next.kind)
      phase.set(next)
    },
    updateConfiguration(patch: Partial<Omit<Configuring, 'kind' | 'sessionId'>>) {
      if (phase.now.kind === 'configuring') phase.set({ ...phase.now, ...patch })
    },
    epoch: () => gate.generation,
    isCurrent: (epoch: number) => gate.isCurrent(epoch),
    /** Retires all work that waits, and returns the new epoch. */
    nextEpoch: () => gate.bump(),
    /** Nothing is current from now on. */
    close: () => gate.dispose(),
    setError: (message: string) => error.set(message),
    fail(epoch: number, cause: unknown) {
      if (gate.isCurrent(epoch)) error.set(errorMessage(cause))
    }
  }
}

export type DebuggerSession = ReturnType<typeof createDebuggerSession>

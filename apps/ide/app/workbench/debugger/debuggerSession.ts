import type {
  DebuggerCommand,
  DebuggerRequest,
  MinecraftLinkState
} from '@salplabs/ide-runtime/protocol'
import { assertPhase, createGenerationGate } from '@salplabs/task-queue'
import { createMemo } from '@solidjs/signals'
import { Cell } from '~/shared/cell'

/** What the debugger is doing. `idle` and `building` have no session with Minecraft yet. */
type DebuggerPhase =
  | { kind: 'idle' | 'building' }
  | { kind: 'connecting'; sessionId: string }
  | { kind: 'listening'; sessionId: string; link: MinecraftLinkState | null; rejoin: Rejoin }
  | { kind: 'running' | 'paused'; sessionId: string; peer: Peer }
  | Configuring

type Rejoin = { token: string; accepted: boolean } | null
type Peer = { address: string; trusted: boolean }

type Configuring = {
  peer: Peer
  requiresPasscode: boolean
  passcode: string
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
  listening: ['idle', 'building', 'listening', 'configuring', 'running', 'paused'],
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

const link = (phase: DebuggerPhase) => (phase.kind === 'listening' ? phase.link : null)
const needsRejoin = (phase: DebuggerPhase) =>
  phase.kind === 'listening' && phase.rejoin?.accepted === false
const peer = (phase: DebuggerPhase) => ('peer' in phase ? phase.peer : null)
const passcode = (phase: DebuggerPhase) => (phase.kind === 'configuring' ? phase.passcode : '')
const requiresPasscode = (phase: DebuggerPhase) =>
  phase.kind === 'configuring' && phase.requiresPasscode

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
      link: createMemo(() => link(phase.value)),
      needsRejoin: createMemo(() => needsRejoin(phase.value)),
      peerAddress: createMemo(() => peer(phase.value)?.address ?? ''),
      peerTrusted: createMemo(() => peer(phase.value)?.trusted ?? false),
      passcode: createMemo(() => passcode(phase.value)),
      requiresPasscode: createMemo(() => requiresPasscode(phase.value)),
      error: () => error.value
    },
    snapshot: () => ({
      status: phase.now.kind,
      sessionId: sessionIdNow(),
      configured: configuredNow(),
      configurationBusy: busy(phase.now),
      peerConfirmed: confirmed(phase.now),
      link: link(phase.now),
      needsRejoin: needsRejoin(phase.now),
      peerAddress: peer(phase.now)?.address ?? '',
      peerTrusted: peer(phase.now)?.trusted ?? false,
      passcode: passcode(phase.now),
      requiresPasscode: requiresPasscode(phase.now),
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
    rejoinWorld() {
      const current = phase.now
      if (current.kind === 'listening' && current.rejoin?.accepted === false)
        phase.set({ ...current, rejoin: { token: current.rejoin.token, accepted: true } })
    },
    takeRejoin() {
      const current = phase.now
      if (current.kind !== 'listening' || !current.rejoin?.accepted) return null
      phase.set({ ...current, rejoin: null })
      return current.rejoin.token
    },
    updateConfiguration(
      patch: Partial<Omit<Configuring, 'kind' | 'sessionId' | 'peer' | 'requiresPasscode'>>
    ) {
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

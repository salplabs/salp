import { assertPhase } from '@salplabs/task-queue'

/** What the debugger is doing. `idle` and `building` have no session with Minecraft yet. */
export type DebuggerPhase =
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

export type DebuggerStatus = DebuggerPhase['kind']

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

/** Throws if `next` can't follow `current`. */
export function nextPhase(current: DebuggerPhase, next: DebuggerPhase): DebuggerPhase {
  if (next.kind !== 'idle') assertPhase(current.kind, PREVIOUS[next.kind], next.kind)
  return next
}

/** What the panels show of a phase. */
export const phaseValues = (phase: DebuggerPhase) => ({
  status: phase.kind,
  sessionId: 'sessionId' in phase ? phase.sessionId : null,
  configured:
    phase.kind === 'configuring'
      ? phase.configured
      : phase.kind === 'running' || phase.kind === 'paused',
  configurationBusy: phase.kind === 'configuring' && phase.flight !== null,
  peerConfirmed: phase.kind === 'configuring' && phase.peerConfirmed
})

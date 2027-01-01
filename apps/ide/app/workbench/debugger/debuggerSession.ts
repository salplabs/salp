import type { DebuggerCommand, DebuggerRequest } from '@salplabs/ide-runtime/protocol'
import { createGenerationGate } from '@salplabs/task-queue'
import { nextPhase, phaseValues, type DebuggerPhase } from './debuggerPhase'
import { createValues } from './debuggerValues'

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
  let phase: DebuggerPhase = { kind: 'idle' }
  const values = createValues({ ...phaseValues(phase), error: '' })

  function show(next: DebuggerPhase) {
    phase = next
    values.set(phaseValues(phase))
  }

  async function command(name: DebuggerCommand, args: Record<string, unknown> = {}) {
    const { sessionId } = values.now
    if (!sessionId) throw new Error('Connect to Minecraft first')
    const response = (await send({ type: 'command', sessionId, command: name, args })) as {
      value: unknown
    }
    if (sessionId !== values.now.sessionId) throw new Error('Debugger session changed')
    return response.value
  }

  return {
    values,
    send,
    command,
    phaseNow: () => phase,
    enter: (next: DebuggerPhase) => show(nextPhase(phase, next)),
    /** Changes what is known while the session is configured. Does nothing in other phases. */
    updateConfiguration(
      patch: Partial<Omit<Extract<DebuggerPhase, { kind: 'configuring' }>, 'kind' | 'sessionId'>>
    ) {
      if (phase.kind === 'configuring') show({ ...phase, ...patch })
    },
    epoch: () => gate.generation,
    isCurrent: (epoch: number) => gate.isCurrent(epoch),
    /** Retires all work that waits, and returns the new epoch. */
    nextEpoch: () => gate.bump(),
    /** Nothing is current from now on. */
    close: () => gate.dispose(),
    setError: (error: string) => values.set({ error }),
    fail(epoch: number, error: unknown) {
      if (gate.isCurrent(epoch)) values.set({ error: errorMessage(error) })
    }
  }
}

export type DebuggerSession = ReturnType<typeof createDebuggerSession>

import type { AgentSteerRequest } from './protocol'

/** Exact-turn command admission. Entries exist only while their provider turn is alive. */
export function createSteeringBroker() {
  type Turn = {
    send: (request: AgentSteerRequest) => Promise<boolean>
    accepted: Map<string, Promise<boolean>>
  }
  const turns = new Map<string, Turn>()
  return {
    register(id: string, send: Turn['send'], signal: AbortSignal) {
      if (signal.aborted) return () => {}
      const turn: Turn = { send, accepted: new Map() }
      turns.set(id, turn)
      const close = () => {
        if (turns.get(id) === turn) turns.delete(id)
        signal.removeEventListener('abort', close)
      }
      signal.addEventListener('abort', close, { once: true })
      return close
    },
    async steer(request: AgentSteerRequest): Promise<boolean> {
      const turn = turns.get(request.clientTurnId)
      if (!turn) return false
      let task = turn.accepted.get(request.messageId)
      if (!task) {
        task = Promise.resolve().then(() =>
          turns.get(request.clientTurnId) === turn ? turn.send(request) : false
        )
        turn.accepted.set(request.messageId, task)
        void task.then(
          accepted => {
            if (!accepted) turn.accepted.delete(request.messageId)
          },
          () => {
            turn.accepted.delete(request.messageId)
          }
        )
      }
      return task
    }
  }
}
export type SteeringBroker = ReturnType<typeof createSteeringBroker>

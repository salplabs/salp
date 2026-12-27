import { HostFailure, hostErrorFromUnknown } from './protocol'
import { workerPanicMessage } from './workerPanic'

type Reply = { id: number; ok: boolean; result?: unknown; error?: unknown }
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }

/** One worker owns its pending requests, terminal failure, and release. */
export function createWorkerRpc(worker: Worker, label: string, onFailure?: (error: Error) => void) {
  const pending = new Map<number, Pending>()
  let nextId = 1
  let terminal: Error | null = null
  const closedError = () =>
    new HostFailure({ code: 'closed', message: `${label} is closed`, paths: [], causes: [] })

  function fail(reason: Error): Error {
    if (terminal) return terminal
    terminal = reason
    try {
      worker.terminate()
    } catch (cleanup) {
      terminal = new AggregateError([reason, cleanup], `${label} cleanup failed`)
    }
    for (const request of pending.values()) request.reject(terminal)
    pending.clear()
    onFailure?.(terminal)
    return terminal
  }

  worker.onmessage = (event: MessageEvent<Reply>) => {
    if (terminal) return
    const panic = workerPanicMessage(event.data)
    if (panic !== undefined) {
      fail(new Error(`${label} panicked: ${panic}`))
      return
    }
    const reply = event.data
    if (!reply || typeof reply.id !== 'number' || typeof reply.ok !== 'boolean') {
      fail(new Error(`${label} returned an invalid response`))
      return
    }
    const request = pending.get(reply.id)
    if (!request) return
    pending.delete(reply.id)
    if (reply.ok) request.resolve(reply.result)
    else request.reject(new HostFailure(hostErrorFromUnknown(reply.error)))
  }
  worker.onerror = event => {
    fail(new Error(event.message || `${label} crashed`))
  }
  worker.onmessageerror = () => {
    fail(new Error(`${label} response could not be decoded`))
  }

  return {
    get closed() {
      return terminal !== null
    },
    fail,
    request<T>(body: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
      if (terminal) return Promise.reject(terminal)
      const id = nextId++
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: value => resolve(value as T), reject })
        try {
          worker.postMessage({ ...body, id }, transfer)
        } catch (error) {
          pending.delete(id)
          reject(new HostFailure(hostErrorFromUnknown(error)))
        }
      })
    },
    dispose() {
      if (terminal) return
      const reason = closedError()
      const failure = fail(reason)
      if (failure !== reason) throw failure
    }
  }
}

export type WorkerRpc = ReturnType<typeof createWorkerRpc>

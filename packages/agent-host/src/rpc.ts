import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { stopProvider } from './process'

import { object, string, type Json } from './json'
export { object, string, type Json }

/** Bidirectional, newline-delimited app-server RPC. Never log provider payloads. */
export class AppServerRpc {
  private nextId = 0
  private buffer = ''
  private closed: Error | null = null
  private pending = new Map<
    number,
    {
      resolve: (value: Json) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  onNotification: (method: string, params: Json) => void = () => {}
  onRequest: (method: string, params: Json) => Promise<unknown> = async () => {
    throw new Error('Unsupported Codex request.')
  }
  onClose: (error: Error) => void = () => {}

  constructor(private child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      if (Buffer.byteLength(this.buffer) > 16_000_000)
        return this.fail(new Error('Codex returned an oversized RPC message.'))
      let end: number
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end)
        this.buffer = this.buffer.slice(end + 1)
        if (!line.trim()) continue
        try {
          this.receive(object(JSON.parse(line)))
        } catch {
          this.fail(new Error('Codex returned invalid app-server data.'))
        }
      }
    })
    // Drain stderr without putting credentials or prompts in the IDE logs.
    child.stderr.resume()
    child.on('error', () =>
      this.fail(new Error('Could not start Codex. Check the agent installation.'))
    )
    child.stdin.on('error', () => this.fail(new Error('The Codex connection closed.')))
    child.once('close', () => this.fail(new Error('Codex exited before the operation finished.')))
  }

  request(method: string, params: unknown, timeout = 30_000): Promise<Json> {
    if (this.closed) return Promise.reject(this.closed)
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Codex did not answer ${method}.`))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      this.send({ id, method, params })
    })
  }

  notify(method: string, params?: unknown): void {
    this.send({ method, ...(params === undefined ? {} : { params }) })
  }
  get alive(): boolean {
    return !this.closed
  }
  close(): void {
    this.fail(new Error('The Codex connection was closed.'))
  }

  private send(message: unknown): void {
    if (!this.closed) this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private receive(message: Json): void {
    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        void this.onRequest(message.method, object(message.params)).then(
          result => this.send({ id: message.id, result }),
          () =>
            this.send({
              id: message.id,
              error: { code: -32603, message: 'Salp could not answer this request.' }
            })
        )
      } else this.onNotification(message.method, object(message.params))
      return
    }
    if (typeof message.id !== 'number') return
    const waiter = this.pending.get(message.id)
    if (!waiter) return
    this.pending.delete(message.id)
    clearTimeout(waiter.timer)
    if (message.error)
      waiter.reject(
        new Error(string(object(message.error).message) || 'Codex rejected the request.')
      )
    else waiter.resolve(object(message.result))
  }

  private fail(error: Error): void {
    if (this.closed) return
    this.closed = error
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.pending.clear()
    stopProvider(this.child)
    this.onClose(error)
  }
}

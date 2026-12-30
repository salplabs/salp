import type * as lsp from 'vscode-languageserver-protocol'
import {
  initializeParams,
  type Method,
  type Notifications,
  type Params,
  type Result
} from './protocol'

/** Says what a message is about, so nobody on its way has to parse it again. */
export interface MessageInfo {
  readonly method: string
  /** The request that this message makes or cancels. */
  readonly id?: number | string
  /** The file it is about. */
  readonly uri?: string
}

/** A message of the server. */
export interface ServerMessage {
  readonly id?: number | string
  readonly method?: string
  readonly params?: unknown
  readonly result?: any
  readonly error?: { readonly code: number; readonly message: string }
}

/** Carries messages to a language server and back, in order. */
export interface Transport {
  /** What the server said it can do, if the host already introduced the client to it. */
  readonly greeting?: lsp.InitializeResult
  /** Optional in-process commands. False requests the ordinary JSON-RPC path. */
  commands?: {
    [M in keyof Notifications]?: (params: Notifications[M]) => boolean
  } & {
    [M in Method]?: (params: Params<M>, id: number) => boolean
  }
  send(message: string, info: MessageInfo): void
  /**
   * Gets every message as an object, because everyone who listens then shares the work of parsing
   * it. Returns a function that ends the subscription.
   */
  subscribe(handler: (message: ServerMessage) => void): () => void
}

export type FailureReason = 'cancelled' | 'timeout' | 'closed' | 'server'

export class LspError extends Error {
  constructor(
    readonly reason: FailureReason,
    message: string,
    readonly code = 0
  ) {
    super(message)
  }

  /** Whether the answer is just not needed or not possible any more, so there is no problem. */
  get isTransient(): boolean {
    return this.reason === 'cancelled' || this.reason === 'closed' || TRANSIENT.includes(this.code)
  }
}
const METHOD_NOT_FOUND = -32601
/** The server stopped working on the request, or the text changed meanwhile. */
const TRANSIENT = [-32800, -32801, -32802]

/** A request that has no answer yet. */
export class Call<M extends Method = Method> {
  declare readonly answer: Promise<Result<M>>
  declare resolve: (result: Result<M>) => void
  declare reject: (error: LspError) => void
  /** When to give up, or 0 while the request waits for the server to start. */
  deadline = 0

  constructor(
    private readonly connection: LspConnection,
    readonly id: number,
    readonly method: M,
    readonly params: Params<M>
  ) {
    this.answer = new Promise((resolve, reject) => {
      this.resolve = resolve
      this.reject = reject
    })
  }

  /**
   * The answer, or undefined if the request failed or was cancelled. That is not the same as null,
   * with which the server says that there is nothing. Problems go to `onError`.
   */
  async orUndefined(signal?: AbortSignal): Promise<Result<M> | undefined> {
    if (signal?.aborted) this.cancel()
    else signal?.addEventListener('abort', this)
    try {
      return await this.answer
    } catch (error) {
      if (!(error instanceof LspError)) throw error
      if (!error.isTransient) this.connection.options.onError?.(error, this.method)
      return undefined
    } finally {
      signal?.removeEventListener('abort', this)
    }
  }

  /** The call itself listens for cancellation, without a closure per request. */
  handleEvent(): void {
    this.cancel()
  }

  cancel(): void {
    this.connection.cancel(this)
  }
}

export interface ConnectionOptions {
  readonly rootUri: string | null
  readonly name?: string
  readonly initializationOptions?: unknown
  /** Milliseconds that a request may take. */
  readonly timeout?: number
  onNotification?(method: string, params: unknown): void
  /** Answers a request of the server. Without an answer, it hears that this is not supported. */
  onRequest?(method: string, params: unknown): object | null | undefined
  /** Called when a request failed whose caller goes on without an answer. */
  onError?(error: LspError, method: Method): void
}

const DEFAULT_TIMEOUT = 12_000

/**
 * Talks to a language server. Requests get a deadline of the same length, so the one that was
 * sent first is due first, and a single timer is enough for all of them.
 */
export class LspConnection {
  /** What the server can do, once it has started. */
  capabilities: lsp.ServerCapabilities | null = null
  /** Sends what the server has to know before it can answer. */
  beforeRequest: () => void = () => {}
  /** The server is ready and knows about no file yet. */
  onReady: () => void = () => {}

  #transport: Transport | null = null
  #unsubscribe?: () => void
  readonly #calls = new Map<number, Call<any>>()
  #lastId = 0
  #timer: ReturnType<typeof setTimeout> | undefined
  readonly #timeout: number

  constructor(readonly options: ConnectionOptions) {
    this.#timeout = options.timeout ?? DEFAULT_TIMEOUT
  }

  get isReady(): boolean {
    return this.capabilities !== null
  }

  /** Starts to talk to a server. Rejects if it does not start, or another one takes its place. */
  async connect(transport: Transport): Promise<void> {
    this.disconnect()
    this.#transport = transport
    this.#unsubscribe = transport.subscribe(this.#receive)
    let { greeting } = transport
    if (!greeting) {
      const { rootUri, initializationOptions, name } = this.options
      const call = this.#createCall(
        'initialize',
        initializeParams(rootUri, initializationOptions, name)
      )
      this.#dispatch(call)
      greeting = await call.answer
    }
    const { capabilities } = greeting
    if (this.#transport !== transport) throw closed()
    this.capabilities = capabilities
    this.notify('initialized', {})
    this.onReady()
    for (const waiting of [...this.#calls.values()]) if (!waiting.deadline) this.#dispatch(waiting)
  }

  disconnect(): void {
    this.#unsubscribe?.()
    this.#unsubscribe = undefined
    this.#transport = this.capabilities = null
    clearTimeout(this.#timer)
    this.#timer = undefined
    for (const call of this.#calls.values()) call.reject(closed())
    this.#calls.clear()
  }

  /** Asks the server about the current text. Before it has started, the request waits. */
  request<M extends Method>(method: M, params: Params<M>): Call<M> {
    const call = this.#createCall(method, params)
    if (!this.#transport) {
      this.#calls.delete(call.id)
      call.reject(closed())
    } else if (this.isReady) {
      this.beforeRequest()
      this.#dispatch(call)
    }
    return call
  }

  /** Notifications before the server has started are dropped. */
  notify<M extends keyof Notifications>(method: M, params: Notifications[M]): void {
    if (!this.isReady) return
    this.#send(method, params)
  }

  cancel(call: Call<any>): void {
    if (!this.#calls.delete(call.id)) return
    call.reject(new LspError('cancelled', `${call.method} was cancelled`))
    if (call.deadline) this.notify('$/cancelRequest', { id: call.id })
  }

  #createCall<M extends Method>(method: M, params: Params<M>): Call<M> {
    const call = new Call(this, ++this.#lastId, method, params)
    this.#calls.set(call.id, call)
    return call
  }

  #dispatch(call: Call<any>): void {
    const { id, method, params } = call
    call.deadline = performance.now() + this.#timeout
    this.#timer ??= setTimeout(this.#expire, this.#timeout)
    this.#send(method, params, id)
  }

  #send(method: Method | keyof Notifications, params: any, id?: number): void {
    const transport = this.#transport!
    if (transport.commands?.[method]?.(params, id!)) return
    transport.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }), {
      method,
      id: method === '$/cancelRequest' ? params.id : id,
      uri: params.textDocument?.uri
    })
  }

  readonly #expire = (): void => {
    this.#timer = undefined
    const now = performance.now()
    for (const call of this.#calls.values()) {
      if (!call.deadline) continue
      if (call.deadline > now) {
        this.#timer = setTimeout(this.#expire, call.deadline - now)
        return
      }
      this.#calls.delete(call.id)
      call.reject(new LspError('timeout', `${call.method} took too long`))
      this.notify('$/cancelRequest', { id: call.id })
    }
  }

  readonly #receive = (message: ServerMessage): void => {
    if (message.method === undefined) {
      // The answer to a request that was cancelled or took too long is not needed.
      const call = this.#calls.get(message.id as number)
      if (!call) return
      this.#calls.delete(call.id)
      const { error } = message
      if (error) call.reject(new LspError('server', error.message, error.code))
      else call.resolve(message.result)
    } else if (message.id === undefined) {
      this.options.onNotification?.(message.method, message.params)
    } else {
      const { id, method, params } = message
      const result = this.options.onRequest?.(method, params)
      const error =
        result === undefined
          ? { code: METHOD_NOT_FOUND, message: `${method} is not supported` }
          : undefined
      this.#transport?.send(JSON.stringify({ jsonrpc: '2.0', id, result, error }), {
        method: 'response'
      })
    }
  }
}

const closed = () => new LspError('closed', 'The language server is not connected')

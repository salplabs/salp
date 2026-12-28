import type * as lsp from 'vscode-languageserver-protocol'
import type { ServerMessage, Transport } from './connection'

interface Sent {
  readonly id?: number
  readonly method: string
  readonly params: any
}

/** Stands in for a language server in tests. It keeps the texts like a real one. */
export class TestServer implements Transport {
  readonly sent: Sent[] = []
  readonly texts = new Map<string, string>()
  private handler: (message: ServerMessage) => void = () => {}

  constructor(
    private readonly startsAtOnce = true,
    private readonly capabilities: lsp.ServerCapabilities = {}
  ) {}

  subscribe(handler: (message: ServerMessage) => void): () => void {
    this.handler = handler
    return () => (this.handler = () => {})
  }

  send(message: string): void {
    const sent = JSON.parse(message) as Sent
    this.sent.push(sent)
    const { method, params } = sent
    if (method === 'initialize' && this.startsAtOnce) this.start()
    if (method === 'textDocument/didOpen')
      this.texts.set(params.textDocument.uri, params.textDocument.text)
    if (method === 'textDocument/didChange')
      for (const change of params.contentChanges) this.change(params.textDocument.uri, change)
  }

  start(): void {
    this.answer('initialize', { capabilities: this.capabilities })
  }

  /** Answers the last request of a kind. */
  answer(method: string, result: unknown): void {
    const { id } = this.sent.findLast(sent => sent.method === method)!
    this.handler({ id, result })
  }

  /** Answers the last request of a kind with an error. */
  fail(method: string, code: number): void {
    const { id } = this.sent.findLast(sent => sent.method === method)!
    this.handler({ id, error: { code, message: 'failed' } })
  }

  notify(method: string, params: unknown): void {
    this.handler({ method, params })
  }

  methods(): string[] {
    return this.sent.map(({ method }) => method)
  }

  /** What was last sent with a method. */
  last(method: string): any {
    return this.sent.findLast(sent => sent.method === method)?.params
  }

  private change(uri: string, { range, text }: { range: lsp.Range; text: string }): void {
    const old = this.texts.get(uri)!
    const offset = ({ line, character }: lsp.Position) => {
      let start = 0
      for (; line > 0; line--) start = old.indexOf('\n', start) + 1
      return start + character
    }
    this.texts.set(uri, old.slice(0, offset(range.start)) + text + old.slice(offset(range.end)))
  }
}

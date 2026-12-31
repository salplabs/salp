import {
  EDITOR_BINARY,
  EDITOR_COMMAND_COLORS,
  EDITOR_COMMAND_COMPLETION,
  EDITOR_COMMAND_EDIT,
  EDITOR_COMMAND_HEADER,
  EDITOR_COMMAND_ID,
  EDITOR_COMMAND_KIND,
  EDITOR_COMMAND_URI_LENGTH,
  type LanguageRequest
} from '@salpland/protocol'
import { decodeBatch } from './lspBinary'
import type { ConnectLink, LinkEvents, LspLink, Position, Range } from './lspLink'
import type { MessageInfo } from '@salpland/pegea-lsp'
import { LspPump, Watchdog } from './lspPump'
import { LANE, laneOf, SyncBarrier } from './lspQueue'
import { decodeResponseFrame, encodeRequestFrame, ownedBuffer } from './serviceFrames'

/**
 * Editor traffic between the page and the language worker, on a port of its own.
 *
 * The page posts one buffer per turn, with any number of commands. Each is a header of 32 bytes,
 * little endian, and then its text in UTF-8:
 *
 *      0  u8   kind
 *      1  u8   lane
 *      2  u16  reserved
 *      4  u32  document
 *      8  u32  version or request
 *     12  u32  start line, start character, end line, end character
 *     28  u32  bytes of text
 *
 * A text of more than {@link LARGE} characters goes along as a string instead, and has the size
 * {@link AS_STRING}. The page copies it several times faster than it encodes it, which the worker
 * does then.
 *
 * A completion has the kind and the character of its trigger in place of the end. The worker
 * pushes what the server says without being asked, and how much it has done.
 */
const HEADER = 32

const KIND = {
  /** A JSON-RPC message. `lane` says what it means for others, `request` whom it is about. */
  message: 0,
  /** These three are the kinds of the engine. */
  edit: EDITOR_COMMAND_EDIT,
  tokens: EDITOR_COMMAND_COLORS,
  complete: EDITOR_COMMAND_COMPLETION,
  /** The text is the URI that the document stands for until it is forgotten. */
  open: 4,
  close: 5,
  /** Reports back once no work is pending. */
  listen: 6,
  /** What `textDocument/didOpen` says of a file, whose text goes along as a string. */
  openLarge: 7
} as const

/** The request has a name instead of a number, which only the message says. */
const NAMED = 128

/** Kept between turns. A larger buffer was for a file that opened, and is let go. */
const KEPT = 4096

const LARGE = 1 << 16
const AS_STRING = 0xffff_ffff

/** The commands of a turn, and their large texts in the same order, if there are any. */
type PortCommands = ArrayBuffer | { readonly buffer: ArrayBuffer; readonly texts: string[] }

/** `settled` and `synced` count since the port opened, so an answer can speak for several. */
type PortReply =
  | {
      settled: number
      synced: number
      listened: number
      /** More will come without another question. */
      pending: boolean
      /** The response frame of the service. */
      frame: ArrayBuffer | null
    }
  | { error: string }

const encoder = new TextEncoder()
const decoder = new TextDecoder()

class PortLink implements LspLink {
  readonly barrier = new SyncBarrier()
  readonly #watchdog = new Watchdog(error => this.#fail(error))
  /** Commands of this turn. */
  #bytes = new Uint8Array(KEPT)
  #view = new DataView(this.#bytes.buffer)
  #length = 0
  #texts: string[] = []
  /** Messages, without what only this port understands. */
  #sent = 0
  #settled = 0
  /** The worker owes no answer to any message. */
  #isIdle = true
  /** What each document stands for. Free places are undefined. */
  readonly #documents: (string | undefined)[] = []
  #last = 0
  #listens = 0
  #isListening = false
  readonly #listeners: { seq: number; resolve: () => void }[] = []
  #isStopped = false

  constructor(
    private readonly port: MessagePort,
    private readonly events: LinkEvents
  ) {
    port.onmessage = this.#receive
    port.onmessageerror = () => this.#fail(new Error('LSP worker reply could not be decoded'))
  }

  send(message: string, { method, id, uri }: MessageInfo): void {
    if (this.#isStopped) return
    if (method === 'textDocument/didOpen' && uri !== undefined) this.#open(uri)
    const isNamed = typeof id === 'string'
    const lane = laneOf(method) | (isNamed ? NAMED : 0)
    if (lane & LANE.sync) this.barrier.admitted++
    this.#sent++
    this.#command(KIND.message, lane, 0, isNamed ? 0 : (id ?? 0), 0, 0, 0, 0, message)
    if (method === 'textDocument/didClose' && uri !== undefined) this.#close(uri)
  }

  open(uri: string, languageId: string, version: number, text: string): boolean {
    if (text.length <= LARGE) return false
    if (this.#isStopped) return true
    this.#open(uri)
    this.barrier.admitted++
    this.#sent++
    const file = JSON.stringify({ uri, languageId, version })
    this.#texts.push(text)
    this.#command(KIND.openLarge, LANE.sync, 0, 0, 0, 0, 0, 0, file)
    return true
  }

  edit(uri: string, version: number, { start, end }: Range, text: string): boolean {
    // Broken surrogate pairs only survive as JSON.
    if (!text.isWellFormed() || (version | 0) !== version) return false
    const document = this.#documentOf(uri)
    if (document < 0) return false
    if (this.#isStopped) return true
    this.barrier.admitted++
    this.#sent++
    const { line: a, character: b } = start
    const { line: c, character: d } = end
    this.#command(KIND.edit, LANE.sync, document, version, a, b, c, d, text)
    return true
  }

  tokens(uri: string, id: number, { start, end }: Range): boolean {
    return this.#ask(KIND.tokens, LANE.background, uri, id, start, end.line, end.character)
  }

  complete(uri: string, id: number, at: Position, kind = 1, character = ''): boolean {
    return this.#ask(KIND.complete, 0, uri, id, at, kind, character.codePointAt(0) ?? 0)
  }

  listen(): Promise<void> {
    if (this.#isStopped) return Promise.resolve()
    const seq = ++this.#listens
    this.#isListening = true
    this.#watchdog.listening(true)
    this.#command(KIND.listen, 0, 0, 0, 0, 0, 0, 0, '')
    return new Promise(resolve => this.#listeners.push({ seq, resolve }))
  }

  stop(error: Error): void {
    if (this.#isStopped) return
    this.#isStopped = true
    this.#watchdog.stop()
    this.port.close()
    this.barrier.fail(error)
    for (const { resolve } of this.#listeners.splice(0)) resolve()
  }

  #ask(
    kind: number,
    lane: number,
    uri: string,
    id: number,
    { line, character }: Position,
    c: number,
    d: number
  ): boolean {
    const document = this.#documentOf(uri)
    if (document < 0) return false
    if (this.#isStopped) return true
    this.#sent++
    this.#command(kind, lane, document, id, line, character, c, d, '')
    return true
  }

  /** The one of the last command, nearly always. Few files are open otherwise. */
  #documentOf(uri: string): number {
    if (this.#documents[this.#last] === uri) return this.#last
    const document = this.#documents.indexOf(uri)
    if (document >= 0) this.#last = document
    return document
  }

  #open(uri: string): void {
    if (!uri.isWellFormed() || this.#documentOf(uri) >= 0) return
    const free = this.#documents.indexOf(undefined)
    const document = free < 0 ? this.#documents.length : free
    this.#documents[document] = uri
    this.#command(KIND.open, 0, document, 0, 0, 0, 0, 0, uri)
  }

  #close(uri: string): void {
    const document = this.#documentOf(uri)
    if (document < 0) return
    this.#documents[document] = undefined
    this.#command(KIND.close, 0, document, 0, 0, 0, 0, 0, '')
  }

  #command(
    kind: number,
    lane: number,
    document: number,
    value: number,
    a: number,
    b: number,
    c: number,
    d: number,
    text: string
  ): void {
    const at = this.#length
    const isLarge = text.length > LARGE
    if (!at) queueMicrotask(this.#flush)
    let end = at + HEADER
    this.#reserve(isLarge ? end : end + 3 * text.length)
    const view = this.#view
    view.setUint32(at, kind | (lane << 8), true)
    view.setUint32(at + 4, document, true)
    view.setUint32(at + 8, value, true)
    view.setUint32(at + 12, a, true)
    view.setUint32(at + 16, b, true)
    view.setUint32(at + 20, c, true)
    view.setUint32(at + 24, d, true)
    if (isLarge) {
      this.#texts.push(text)
      view.setUint32(at + 28, AS_STRING, true)
    } else if (text) {
      const { written } = encoder.encodeInto(text, this.#bytes.subarray(end))
      view.setUint32(at + 28, written, true)
      end += written
    } else view.setUint32(at + 28, 0, true)
    this.#length = end
  }

  #reserve(length: number): void {
    if (length <= this.#bytes.length) return
    const bytes = new Uint8Array(Math.max(length, 2 * this.#bytes.length))
    bytes.set(this.#bytes.subarray(0, this.#length))
    this.#bytes = bytes
    this.#view = new DataView(bytes.buffer)
  }

  readonly #flush = (): void => {
    const length = this.#length
    const texts = this.#texts
    this.#length = 0
    if (texts.length) this.#texts = []
    if (this.#isStopped) return
    const { buffer } = this.#bytes.slice(0, length)
    if (this.#bytes.length > KEPT) {
      this.#bytes = new Uint8Array(KEPT)
      this.#view = new DataView(this.#bytes.buffer)
    }
    // An older message that still has no answer is what the watchdog is about.
    if (this.#isIdle && this.#sent > this.#settled) {
      this.#isIdle = false
      this.#watchdog.sending(true)
    }
    const commands: PortCommands = texts.length ? { buffer, texts } : buffer
    this.port.postMessage(commands, [buffer])
  }

  readonly #receive = ({ data }: MessageEvent<PortReply>): void => {
    if (this.#isStopped) return
    if ('error' in data) return this.#fail(new Error(data.error))
    const { settled, synced, listened, pending, frame } = data
    const isListening = pending || listened < this.#listens
    // An answer to what was sent does not prove that the listener is alive, nor the other way.
    const isAnswer = settled > this.#settled
    if (isAnswer) {
      this.#settled = settled
      this.#isIdle = settled >= this.#sent
      this.#watchdog.sending(!this.#isIdle)
    }
    if (!isAnswer || isListening !== this.#isListening) this.#watchdog.listening(isListening)
    this.#isListening = isListening
    try {
      if (frame) this.events.onBatch(portBatch(frame))
    } catch (cause) {
      this.#fail(cause instanceof Error ? cause : new Error(String(cause)))
      return
    }
    this.barrier.reach(synced)
    while (this.#listeners.length && this.#listeners[0]!.seq <= listened)
      this.#listeners.shift()!.resolve()
  }

  #fail(error: Error): void {
    if (this.#isStopped) return
    this.stop(error)
    this.events.onFailure(error)
  }
}

function portBatch(frame: ArrayBuffer) {
  const { response } = decodeResponseFrame(frame)
  if (response.type !== 'messages') throw new Error(`language: unexpected ${response.type}`)
  return decodeBatch(response)
}

/** Page: talks to the session that the worker serves on the other end of `port`. */
export const portLink =
  (port: MessagePort): ConnectLink =>
  events =>
    new PortLink(port, events)

type Answer = { readonly frame: ArrayBuffer; readonly pending: boolean }

/** Worker: `dispatch` runs a request of the service, in order unless it only waits. */
export function serveEditorPort(
  port: MessagePort,
  sessionId: string,
  dispatch: (frame: Uint8Array, isOrdered: boolean) => Promise<Uint8Array>
): void {
  /** The URI of each open document, as the engine reads it. */
  const documents: Uint8Array[] = []
  let listened = 0
  const language = async (request: LanguageRequest, isOrdered: boolean): Promise<Answer> => {
    const bytes = await dispatch(encodeRequestFrame({ domain: 'language', request }), isOrdered)
    const { response } = decodeResponseFrame(bytes)
    if (response.type !== 'messages')
      throw new Error(`language/${request.type}: unexpected ${response.type}`)
    return { frame: ownedBuffer(bytes), pending: response.pending }
  }
  const post = (answer: Answer | undefined) => {
    const frame = answer?.frame ?? null
    const reply: PortReply = {
      settled: pump.queue.settled,
      synced: pump.queue.barrier.delivered,
      listened,
      pending: !!answer?.pending || pump.isListening,
      frame
    }
    port.postMessage(reply, frame ? [frame] : [])
  }
  const pump: LspPump<Uint8Array, Answer> = new LspPump<Uint8Array, Answer>({
    send: messages => language({ type: 'sendMessages', sessionId, messages }, true),
    awaitMessages: () => language({ type: 'awaitMessages', sessionId }, false),
    onBatch: post,
    onFailure: ({ message }) => port.postMessage({ error: message } satisfies PortReply)
  })
  const { queue } = pump

  /** The binary command of the engine, which names the file by its URI. */
  function command(kind: number, header: Uint8Array, uri: Uint8Array, text: Uint8Array) {
    const at = EDITOR_COMMAND_HEADER + uri.length
    const bytes = new Uint8Array(at + text.length)
    bytes[0] = EDITOR_BINARY
    bytes[EDITOR_COMMAND_KIND] = kind
    bytes.set(header, EDITOR_COMMAND_ID)
    new DataView(bytes.buffer).setUint32(EDITOR_COMMAND_URI_LENGTH, uri.length, true)
    bytes.set(uri, EDITOR_COMMAND_HEADER)
    bytes.set(text, at)
    return bytes
  }

  port.onmessage = ({ data }: MessageEvent<PortCommands>) => {
    const { buffer, texts } = data instanceof ArrayBuffer ? { buffer: data, texts: [] } : data
    const bytes = new Uint8Array(buffer)
    const view = new DataView(buffer)
    let large = 0
    for (let at = 0; at < bytes.length;) {
      const kind = bytes[at]!
      const lane = bytes[at + 1]!
      const document = view.getUint32(at + 4, true)
      const value = view.getUint32(at + 8, true)
      const from = at + HEADER
      const size = view.getUint32(at + 28, true)
      const next = size === AS_STRING ? from : from + size
      const text = size === AS_STRING ? encoder.encode(texts[large++]) : bytes.subarray(from, next)
      // The engine has version or request and the range in the same order, before the length.
      const header = bytes.subarray(at + 8, at + 28)
      at = next
      switch (kind) {
        case KIND.open:
          // A view would keep the whole buffer, which also has the text of the file that opens.
          documents[document] = text.slice()
          break
        case KIND.close:
          delete documents[document]
          break
        case KIND.listen:
          void pump.listen().then(() => {
            listened++
            post(undefined)
          })
          break
        case KIND.openLarge:
          queue.send(openMessage(decoder.decode(text), texts[large++]!), lane, undefined)
          break
        case KIND.message:
          queue.send(text, lane & ~NAMED, lane & NAMED ? nameOf(text) : value)
          break
        default:
          // The version of an edit must not pass for a request that someone cancels.
          queue.send(
            command(kind, header, documents[document]!, text),
            lane,
            kind === KIND.edit ? undefined : value
          )
      }
    }
  }
}

function openMessage(file: string, text: string): Uint8Array {
  const params = { textDocument: { ...JSON.parse(file), text } }
  return encoder.encode(JSON.stringify({ jsonrpc: '2.0', method: 'textDocument/didOpen', params }))
}

/** The request that a message makes, or else cancels. */
function nameOf(message: Uint8Array): string | number | undefined {
  const { id, params } = JSON.parse(decoder.decode(message)) as {
    id?: string
    params?: { id?: string }
  }
  return id ?? params?.id
}

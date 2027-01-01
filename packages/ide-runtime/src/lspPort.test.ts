import { createHook } from 'node:async_hooks'
import {
  decodeFrame,
  EDITOR_BINARY,
  EDITOR_COMMAND_EDIT,
  EDITOR_COMMAND_END_CHARACTER,
  EDITOR_COMMAND_HEADER,
  EDITOR_COMMAND_ID,
  EDITOR_COMMAND_KIND,
  EDITOR_COMMAND_START_CHARACTER,
  EDITOR_COMMAND_URI_LENGTH,
  encodeFrame,
  type Request
} from '@salplabs/protocol'
import type { MessageInfo } from '@salplabs/pegea-lsp'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import type { LspMessageBatch } from './lspBinary'
import { serviceLink, type LspLink } from './lspLink'
import { BusyWatch } from './busyWatch'
import { portLink, serveEditorPort } from './lspPort'
import { decodeBatch } from './lspBinary'
import { TestMessageChannel } from './test/messageChannel'

afterEach(() => vi.useRealTimers())

const encoder = new TextEncoder()
const decoder = new TextDecoder()

type Dispatch = (bytes: Uint8Array) => Promise<Uint8Array>

/**
 * A language engine that applies edits and answers a completion with the text it has. It reads the
 * binary commands the way `crates/lsp/src/editor.rs` does.
 */
class Engine {
  readonly texts = new Map<string, string>()
  readonly log: string[] = []
  readonly requests: string[] = []
  background: string[] = []
  /** Holds every answer until it resolves. */
  gate: Promise<void> = Promise.resolve()

  readonly dispatch: Dispatch = async bytes => {
    const { request } = decodeFrame<Request>(bytes) as {
      request: { type: string; messages: Uint8Array[] }
    }
    this.requests.push(request.type)
    await this.gate
    const answers =
      request.type === 'sendMessages'
        ? request.messages.flatMap(message => this.#handle(message))
        : this.background.splice(0, 1)
    return encodeFrame({
      domain: 'language',
      response: {
        type: 'messages',
        messages: answers.map(answer => encoder.encode(answer)),
        pending: this.background.length > 0
      }
    })
  }

  #handle(message: Uint8Array): string[] {
    if (message[0] !== EDITOR_BINARY) {
      const { id, method, params } = JSON.parse(decoder.decode(message))
      this.log.push(id === undefined ? method : `${method} ${id}`)
      if (method === 'textDocument/didOpen')
        this.texts.set(params.textDocument.uri, params.textDocument.text)
      if (method === 'textDocument/didClose') this.texts.delete(params.textDocument.uri)
      if (method === 'textDocument/didChange')
        for (const { range, text } of params.contentChanges)
          this.#edit(params.textDocument.uri, range.start.character, range.end.character, text)
      return id === undefined ? [] : [JSON.stringify({ id, result: params ?? null })]
    }
    const view = new DataView(message.buffer, message.byteOffset, message.byteLength)
    const value = view.getUint32(EDITOR_COMMAND_ID, true)
    const at = EDITOR_COMMAND_HEADER + view.getUint32(EDITOR_COMMAND_URI_LENGTH, true)
    const uri = decoder.decode(message.subarray(EDITOR_COMMAND_HEADER, at))
    this.log.push(`${message[EDITOR_COMMAND_KIND]} ${value | 0}`)
    if (message[EDITOR_COMMAND_KIND] === EDITOR_COMMAND_EDIT) {
      const text = decoder.decode(message.subarray(at))
      this.#edit(
        uri,
        view.getUint32(EDITOR_COMMAND_START_CHARACTER, true),
        view.getUint32(EDITOR_COMMAND_END_CHARACTER, true),
        text
      )
      return []
    }
    return [JSON.stringify({ id: value, result: this.texts.get(uri) })]
  }

  /** Texts here have one line. */
  #edit(uri: string, from: number, to: number, insert: string): void {
    const text = this.texts.get(uri)!
    this.texts.set(uri, text.slice(0, from) + insert + text.slice(to))
  }
}

const uris = ['file:///p/BP/a.json', 'file:///p/BP/ü b.json', 'file:///p/c.json']
const range = (from: number, to: number) => ({
  start: { line: 0, character: from },
  end: { line: 0, character: to }
})

function throughPort(engine: Engine) {
  const channel = new TestMessageChannel()
  const answers: unknown[] = []
  const onFailure = vi.fn()
  serveEditorPort(channel.port2 as unknown as MessagePort, 's', engine.dispatch)
  const link = portLink(
    channel.port1 as unknown as MessagePort,
    new BusyWatch()
  )({
    onBatch: ({ messages }) => answers.push(...messages),
    onFailure
  })
  return { link, answers, onFailure, channel }
}

function throughCalls(engine: Engine) {
  const answers: unknown[] = []
  const call = async (request: object) => {
    const bytes = encodeFrame({ domain: 'language', request })
    const { response } = decodeFrame<{ response: Parameters<typeof decodeBatch>[0] }>(
      await engine.dispatch(bytes)
    )
    return decodeBatch(response)
  }
  const link = serviceLink({
    send: messages =>
      call({
        type: 'sendMessages',
        messages: messages.map(message =>
          typeof message === 'string' ? encoder.encode(message) : message
        )
      }),
    awaitMessages: () => call({ type: 'awaitMessages' })
  })({ onBatch: ({ messages }: LspMessageBatch) => answers.push(...messages), onFailure: vi.fn() })
  return { link, answers }
}

function json(link: LspLink, method: string, params: Record<string, any>, id?: number | string) {
  const info: MessageInfo = { method, id: id ?? params.id, uri: params.textDocument?.uri }
  link.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }), info)
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

it.each(['port', 'calls'])(
  'keeps the text and answers right through 1,000 edits, completions, cancels and queries (%s)',
  async kind => {
    let seed = 7
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below
    const engine = new Engine()
    const { link, answers } = kind === 'port' ? throughPort(engine) : throughCalls(engine)
    const texts = uris.map(() => 'start')
    for (const uri of uris)
      json(link, 'textDocument/didOpen', { textDocument: { uri, version: 1, text: 'start' } })
    const expected = new Map<number, string>()
    const cancelled = new Set<number>()
    let id = 0
    for (let step = 0; step < 1000; step++) {
      const file = random(3)
      const uri = uris[file]!
      const text = texts[file]!
      const from = random(text.length + 1)
      const to = Math.min(text.length, from + random(3))
      // A lone half of a pair has to take the way through JSON, which escapes it.
      const insert = ['a', '😀', 'ü\n', '', 'long text', '\ud800'][random(step % 50 ? 5 : 6)]!
      if (!link.edit(uri, step + 2, range(from, to), insert))
        json(link, 'textDocument/didChange', {
          textDocument: { uri, version: step + 2 },
          contentChanges: [{ range: range(from, to), text: insert }]
        })
      texts[file] = text.slice(0, from) + insert + text.slice(to)
      if (random(3) === 0) {
        expect(link.complete(uri, ++id, { line: 0, character: 0 })).toBe(true)
        expected.set(id, texts[file]!)
        if (random(3) === 0) {
          json(link, '$/cancelRequest', { id })
          cancelled.add(id)
        }
      }
      if (random(20) === 0) {
        await link.barrier.wait()
        expect(engine.texts.get(uri)).toBe(texts[file])
      }
      if (random(10) === 0) await settle()
    }
    await link.barrier.wait()
    await settle()
    expect(uris.map(uri => engine.texts.get(uri))).toEqual(texts)
    const got = new Map(
      answers.map(answer => {
        const { id, result } = JSON.parse(answer as string)
        return [id as number, result as string] as const
      })
    )
    for (const [id, text] of expected) {
      if (!cancelled.has(id)) expect(got.get(id)).toBe(text)
      else if (got.has(id)) expect(got.get(id)).toBe(text)
    }
    expect(cancelled.size).toBeGreaterThan(20)
  }
)

it('sends an edit as one small buffer, without a promise and without a timer of its own', async () => {
  const engine = new Engine()
  const { link, channel } = throughPort(engine)
  const uri = 'file:///' + 'x'.repeat(90)
  json(link, 'textDocument/didOpen', { textDocument: { uri, version: 1, text: '' } })
  link.edit(uri, 2, range(0, 0), 'a')
  await link.barrier.wait()
  const before = channel.port1.sent.length
  const answered = channel.port2.sent.length
  const timers = vi.spyOn(globalThis, 'setTimeout')
  let promises = 0
  const hook = createHook({
    init: (_id, type) => void (type === 'PROMISE' && promises++)
  }).enable()
  for (let version = 3; version < 103; version++) link.edit(uri, version, range(0, 0), 'a')
  hook.disable()
  expect(promises).toBe(0)
  await link.barrier.wait()
  // One turn is one message, whatever it holds.
  expect(channel.port1.sent.length).toBe(before + 1)
  expect(timers).not.toHaveBeenCalled()

  link.edit(uri, 103, range(0, 0), 'a')
  await link.barrier.wait()
  expect(channel.port1.sent.length).toBe(before + 2)
  expect(channel.port2.sent.length).toBe(answered + 2)
  const buffer = channel.port1.sent.at(-1)
  expect(buffer).toBeInstanceOf(ArrayBuffer)
  expect(engine.texts.get(uri)).toBe('a'.repeat(102))
  timers.mockRestore()
  link.stop(new Error('done'))
})

it('leaves large texts to the worker to encode, in order with all others', async () => {
  const engine = new Engine()
  const { link, channel } = throughPort(engine)
  const [a, b] = uris as [string, string]
  const large = 'ü😀 "a'.repeat(20_000)
  const broken = large + '\ud800'
  const encode = vi.spyOn(TextEncoder.prototype, 'encodeInto')
  expect(link.open(a, 'json', 1, broken)).toBe(true)
  expect(link.open(b, 'json', 1, '')).toBe(false)
  json(link, 'textDocument/didOpen', { textDocument: { uri: b, version: 1, text: '' } })
  link.edit(a, 2, range(0, 0), '1')
  link.edit(b, 2, range(0, 0), large)
  link.edit(a, 3, range(1, 1), large)
  link.edit(b, 3, range(0, 0), '2')
  await link.barrier.wait()
  expect(channel.port1.sent).toHaveLength(1)
  for (const [text] of encode.mock.calls) expect(text.length).toBeLessThan(200)
  expect(engine.texts.get(a) === '1' + large + broken).toBe(true)
  expect(engine.texts.get(b) === '2' + large).toBe(true)

  // The next turn has none of them left.
  link.edit(b, 4, range(0, 0), '3')
  await link.barrier.wait()
  expect(channel.port1.sent.at(-1)).toBeInstanceOf(ArrayBuffer)
  expect(engine.texts.get(b) === '32' + large).toBe(true)
  encode.mockRestore()
  link.stop(new Error('done'))
})

it('takes 33 bytes for a letter', () => {
  const posted: number[] = []
  const channel = new TestMessageChannel()
  const { port1 } = channel
  port1.postMessage = message => void posted.push((message as ArrayBuffer).byteLength)
  const link = portLink(
    port1 as unknown as MessagePort,
    new BusyWatch()
  )({ onBatch() {}, onFailure() {} })
  const uri = 'file:///' + 'x'.repeat(90)
  json(link, 'textDocument/didOpen', { textDocument: { uri, version: 1, text: '' } })
  return settle().then(async () => {
    link.edit(uri, 2, range(0, 0), 'a')
    await settle()
    expect(posted.at(-1)).toBe(33)
    link.stop(new Error('done'))
  })
})

it('gets background results without asking for each', async () => {
  const engine = new Engine()
  const { link, answers, channel } = throughPort(engine)
  engine.background = ['{"method":"a"}', '{"method":"b"}', '{"method":"c"}']
  json(link, 'textDocument/didSave', { textDocument: { uri: uris[0] } })
  await vi.waitFor(() => expect(answers).toHaveLength(3))
  expect(channel.port1.sent).toHaveLength(1)
  // The listener reports when nothing is left, and then rests.
  await link.listen()
  await settle()
  expect(engine.requests).toEqual(['sendMessages', ...Array(4).fill('awaitMessages')])
})

it('cancels what still waits in the worker, by number and by name', async () => {
  const engine = new Engine()
  const gate = Promise.withResolvers<void>()
  engine.gate = gate.promise
  const { link, answers } = throughPort(engine)
  json(link, 'initialized', {})
  await settle()
  json(link, 'textDocument/hover', {}, 4)
  json(link, 'textDocument/hover', {}, 'ide-1')
  json(link, 'textDocument/foldingRange', {}, 5)
  json(link, '$/cancelRequest', { id: 4 })
  json(link, '$/cancelRequest', { id: 'ide-1' })
  json(link, '$/cancelRequest', { id: 5 })
  json(link, 'textDocument/hover', {}, 6)
  gate.resolve()
  await vi.waitFor(() => expect(answers).toHaveLength(1))
  expect(engine.log).toEqual(['initialized', 'textDocument/hover 6'])
  // The host has seen this one, so it hears about the end of it.
  json(link, '$/cancelRequest', { id: 6 })
  await settle()
  expect(engine.log.at(-1)).toBe('$/cancelRequest')
})

it.each([0, -1, 0xffff_ffff])('keeps a file that opens when request %d is cancelled', async id => {
  const engine = new Engine()
  const { link } = throughPort(engine)
  json(link, 'textDocument/didOpen', { textDocument: { uri: uris[0]!, version: 1, text: '' } })
  json(link, 'textDocument/hover', {}, id)
  json(link, '$/cancelRequest', { id })
  await link.barrier.wait()
  expect(engine.log).toEqual(['textDocument/didOpen'])
})

it('leaves a number that does not fit the header to JSON', async () => {
  const engine = new Engine()
  const { link, answers } = throughPort(engine)
  const uri = uris[0]!
  json(link, 'textDocument/didOpen', { textDocument: { uri, version: 1, text: '' } })
  expect(link.complete(uri, 2 ** 32, { line: 0, character: 0 })).toBe(false)
  json(link, 'textDocument/hover', {}, 2 ** 32)
  await vi.waitFor(() => expect(answers).toHaveLength(1))
  expect(engine.log.at(-1)).toBe(`textDocument/hover ${2 ** 32}`)
})

it('asks for JSON when a file is not open, and gives its place to the next one', async () => {
  const engine = new Engine()
  const { link } = throughPort(engine)
  const [a, b] = uris as [string, string]
  expect(link.edit(a, 1, range(0, 0), 'x')).toBe(false)
  const open = (uri: string) =>
    json(link, 'textDocument/didOpen', { textDocument: { uri, version: 1, text: '' } })
  open(a)
  expect(link.edit(a, 2, range(0, 0), 'old')).toBe(true)
  json(link, 'textDocument/didClose', { textDocument: { uri: a } })
  open(b)
  expect(link.edit(a, 3, range(0, 0), 'x')).toBe(false)
  expect(link.edit(b, 2, range(0, 0), 'new')).toBe(true)
  await link.barrier.wait()
  expect([...engine.texts]).toEqual([[b, 'new']])
})

it('reports an error of the service once and ends every wait', async () => {
  const engine = new Engine()
  const { link, onFailure } = throughPort(engine)
  engine.gate = Promise.reject(new Error('session is gone'))
  engine.gate.catch(() => undefined)
  json(link, 'textDocument/didSave', {})
  const listening = link.listen()
  await expect(link.barrier.wait()).rejects.toThrow('session is gone')
  await listening
  expect(onFailure).toHaveBeenCalledOnce()
  await expect(link.barrier.wait()).rejects.toThrow('session is gone')
})

it.each(['sendMessages', 'awaitMessages'])('says when %s gets no answer', async type => {
  vi.useFakeTimers()
  const channel = new TestMessageChannel()
  const onFailure = vi.fn()
  const onBusy = vi.fn()
  serveEditorPort(channel.port2 as unknown as MessagePort, 's', () => new Promise(() => {}))
  const watch = new BusyWatch(onBusy)
  const link = portLink(channel.port1 as unknown as MessagePort, watch)({ onBatch() {}, onFailure })
  if (type === 'sendMessages') json(link, 'textDocument/didSave', {})
  else void link.listen()
  await vi.advanceTimersByTimeAsync(15_999)
  // Asking again is no answer.
  json(link, 'textDocument/didSave', {})
  expect(onBusy).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(onBusy.mock.calls).toEqual([[true]])
  await vi.advanceTimersByTimeAsync(600_000)
  expect(onBusy.mock.calls).toEqual([[true]])
  expect(onFailure).not.toHaveBeenCalled()
  link.stop(new Error('done'))
})

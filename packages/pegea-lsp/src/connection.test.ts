import { EditorDocument, Text } from '@salplabs/pegea/document'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { changesFrom, Diagnostics, LspConnection, LspDocuments, type LspError } from '.'
import { TestServer } from './testServer'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const hover = { textDocument: { uri: 'file:///a.json' }, position: { line: 0, character: 0 } }

async function start(server = new TestServer()) {
  const onError = vi.fn()
  const connection = new LspConnection({ rootUri: 'file:///', timeout: 1000, onError })
  const documents = new LspDocuments(connection)
  const started = connection.connect(server)
  return { server, connection, documents, onError, started }
}

describe('LspConnection', () => {
  it('holds requests back until the server has started and knows the open files', async () => {
    const { server, connection, documents, started } = await start(new TestServer(false))
    documents.acquire('file:///a.json', 'json', new EditorDocument('{}'))
    const call = connection.request('textDocument/hover', hover)
    expect(server.methods()).toEqual(['initialize'])
    server.start()
    await started
    expect(server.methods()).toEqual([
      'initialize',
      'initialized',
      'textDocument/didOpen',
      'textDocument/hover'
    ])
    server.answer('textDocument/hover', { contents: 'hi' })
    expect(await call.answer).toEqual({ contents: 'hi' })
  })

  it('cancels, and ignores the answer that still arrives', async () => {
    const { server, connection, started, onError } = await start()
    await started
    const call = connection.request('textDocument/hover', hover)
    const answer = call.orUndefined()
    call.cancel()
    server.answer('textDocument/hover', { contents: 'late' })
    expect(await answer).toBeUndefined()
    expect(server.last('$/cancelRequest')).toEqual({ id: call.id })
    expect(onError).not.toHaveBeenCalled()
  })

  it('cancels a pending call on abort and stops listening after a reply', async () => {
    const { server, connection, started } = await start()
    await started
    const controller = new AbortController()
    const { signal } = controller
    const done = connection.request('textDocument/hover', hover)
    const cancel = vi.spyOn(done, 'cancel')
    const result = done.orUndefined(signal)
    server.answer('textDocument/hover', null)
    expect(await result).toBeNull()

    const pending = connection.request('textDocument/hover', hover)
    const answer = pending.orUndefined(signal)
    controller.abort()
    expect(await answer).toBeUndefined()
    expect(server.last('$/cancelRequest')).toEqual({ id: pending.id })
    expect(cancel).not.toHaveBeenCalled()

    const late = connection.request('textDocument/hover', hover)
    expect(await late.orUndefined(signal)).toBeUndefined()
    expect(server.last('$/cancelRequest')).toEqual({ id: late.id })
  })

  it('gives every request its own time with one timer', async () => {
    const { connection, started } = await start()
    await started
    const reasons: string[] = []
    const ask = (name: string) =>
      connection
        .request('textDocument/hover', hover)
        .answer.catch((error: LspError) => reasons.push(`${name} ${error.reason}`))
    void ask('first')
    await vi.advanceTimersByTimeAsync(400)
    void ask('second')
    await vi.advanceTimersByTimeAsync(600)
    expect(reasons).toEqual(['first timeout'])
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(reasons).toEqual(['first timeout', 'second timeout'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fails open requests when the server goes away, and opens the files at the next one', async () => {
    const { server, connection, documents, started } = await start()
    await started
    const document = new EditorDocument('ab')
    documents.acquire('file:///a.json', 'json', document)
    const answer = connection.request('textDocument/hover', hover).answer
    connection.disconnect()
    await expect(answer).rejects.toMatchObject({ reason: 'closed' })
    document.edit({ changes: [{ from: 1, to: 1, insert: Text.of('-') }] })
    const next = new TestServer()
    await connection.connect(next)
    expect(next.last('textDocument/didOpen').textDocument).toMatchObject({
      text: 'a-b',
      version: 1
    })
    expect(server.methods()).not.toContain('textDocument/didChange')
  })
})

describe('LspDocuments', () => {
  async function open(text: string) {
    const parts = await start()
    await parts.started
    const document = new EditorDocument(text)
    const opened = parts.documents.acquire('file:///a.json', 'json', document)
    const edit = (...changes: [from: number, to: number, insert: string][]) =>
      document.edit({
        changes: changes.map(([from, to, insert]) => ({ from, to, insert: Text.of(insert) }))
      })
    return { ...parts, document, opened, edit }
  }

  it('sends what was typed as one change, right before a request', async () => {
    const { server, connection, edit } = await open('one\ntwo')
    edit([4, 4, 'a'])
    edit([5, 5, 'b'])
    edit([6, 6, 'c'])
    connection.request('textDocument/hover', hover)
    expect(server.methods().slice(-2)).toEqual(['textDocument/didChange', 'textDocument/hover'])
    const at = { line: 1, character: 0 }
    expect(server.last('textDocument/didChange')).toEqual({
      textDocument: { uri: 'file:///a.json', version: 3 },
      contentChanges: [{ range: { start: at, end: at }, text: 'abc' }]
    })
  })

  it('replays distant groups with different UTF-16 length changes as separate ranges', async () => {
    const group = '😀x\n'.repeat(10)
    const gap = '-'.repeat(4000)
    const { server, document, documents, edit } = await open(group + gap + group)
    const changes: [number, number, string][] = []
    for (const base of [0, group.length + gap.length])
      for (let i = 0; i < 10; i++) {
        const from = base + i * 4 + 2
        changes.push([from, from + 1, base ? '' : '🌱\n'])
      }
    edit(...changes)
    documents.flush()
    expect(server.last('textDocument/didChange').contentChanges).toHaveLength(2)
    expect(server.texts.get('file:///a.json')).toBe(document.text.toString())
  })

  it.each([
    // The last edit forces a wide span unless the whole batch qualifies as dense.
    { count: 16, gap: 0, span: 4000, ranges: 16 },
    { count: 17, gap: 0, span: 17 * 128 - 1, ranges: 1 },
    { count: 17, gap: 0, span: 17 * 128, ranges: 2 },
    { count: 17, gap: 12, span: 4000, ranges: 2 },
    { count: 17, gap: 13, span: 4000, ranges: 17 },
    { count: 17, gap: 249, span: 4001, ranges: 17 }
  ])(
    'replays $count edits across $span units with gaps of $gap',
    async ({ count, gap, span, ranges }) => {
      const source = '0123456789\n'.repeat(400).slice(0, span)
      const { server, document, documents, edit } = await open(source)
      const changes: [number, number, string][] = []
      let expected = ''
      let cursor = 0
      for (let i = 0; i < count; i++) {
        const from = i === count - 1 ? span - 1 : i * (gap + 1)
        const insert = ['🌱\n', '', String(i)][i % 3]!
        changes.push([from, from + 1, insert])
        expected += source.slice(cursor, from) + insert
        cursor = from + 1
      }
      edit(...changes)
      documents.flush()
      expect(server.last('textDocument/didChange').contentChanges).toHaveLength(ranges)
      expect(server.texts.get('file:///a.json')).toBe(expected)
      expect(document.text.toString()).toBe(expected)
    }
  )

  it('keeps coincident edits and typing in order across pending batches', async () => {
    const gap = '-'.repeat(4000)
    const { server, document, documents, edit } = await open('x\n' + gap)
    edit([0, 0, 'a'])
    edit([1, 1, 'b'])
    for (const [prefix, replaced] of [
      ['😀', 'x'],
      ['🌱', '😀']
    ] as const) {
      const end = document.text.length
      const tail: [number, number, string][] = Array.from({ length: 14 }, (_, i) => [
        end,
        end,
        String(i)
      ])
      edit([2, 2, prefix], [2, 2, '\n'], [2, 2 + replaced.length, 'X'], ...tail)
    }
    edit([2, 2, 'c'])
    edit([3, 3, 'd'])
    expect(server.methods()).not.toContain('textDocument/didChange')
    documents.flush()
    const sent = server.last('textDocument/didChange')
    expect(sent.textDocument.version).toBe(6)
    expect(sent.contentChanges).toHaveLength(6)
    expect(sent.contentChanges[0].text).toBe('ab')
    expect(sent.contentChanges[5].text).toBe('cd')
    const expected = 'abcd🌱\nX\nX\n' + gap + '012345678910111213'.repeat(2)
    expect(server.texts.get('file:///a.json')).toBe(expected)
    expect(document.text.toString()).toBe(expected)
  })

  it('keeps the server at the same text through random edits', async () => {
    const { server, document, edit } = await open('0123456789\n'.repeat(40))
    let seed = 7
    const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit
    for (let step = 0; step < 400; step++) {
      const changes: [number, number, string][] = []
      const count = step % 5 ? 1 : 1 + random(30)
      let at = 0
      for (let index = 0; index < count; index++) {
        const from = at + random(8)
        const to = from + random(3)
        if (to > document.text.length) break
        changes.push([from, to, ['x', '', '\n', 'yy\nz'][random(4)]!])
        at = to + 1
      }
      edit(...changes)
      if (step % 7 === 0) await vi.runAllTimersAsync()
    }
    await vi.runAllTimersAsync()
    expect(server.texts.get('file:///a.json')).toBe(document.text.toString())
  })

  it('finds where an answer about an older text belongs', async () => {
    const { opened, documents, edit } = await open('one\ntwo')
    const asked = opened.snapshot()
    edit([0, 0, 'new\n'])
    documents.flush()
    edit([4, 5, ''])
    expect(opened.offsetAt(asked, { line: 1, character: 1 })).toBe(8)
    expect(opened.takeSent(1)!.text.toString()).toBe('new\none\ntwo')
    expect(opened.takeSent(0)).toBeNull()
  })

  it('maps both sides through exactly 1024 edits after the sent text expires', async () => {
    const { opened, documents, edit } = await open('one\ntwo')
    const asked = opened.snapshot()
    const position = { line: 1, character: 0 }
    edit([0, 3, '😀'], [4, 4, 'x'.repeat(4096)])
    const second = opened.snapshot()
    for (let count = 1; count < 1024; count++) edit([0, 0, 'x'])
    documents.flush()
    opened.takeSent(undefined)
    expect(opened.takeSent(asked.version)).toBeNull()
    expect(opened.offsetAt(asked, position, -1)).toBe(1023 + 3)
    expect(opened.offsetAt(asked, position, 1)).toBe(1023 + 3 + 4096)
    edit([0, 0, 'x'])
    expect(opened.offsetAt(asked, position)).toBe(-1)
    expect(opened.offsetAt(second, position)).toBe(1024 + 3)
  })

  it('ignores diagnostics once even one edit of the required mapping has expired', async () => {
    const { opened, documents, document } = await open('abc')
    const diagnostics = new Diagnostics(documents)
    const listener = vi.fn()
    diagnostics.subscribe(listener)
    const range = { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } }
    const report = { uri: opened.uri, version: 0, diagnostics: [{ range, message: 'b' }] }
    const prepend = () => document.apply([{ from: 0, to: 0, insert: Text.of('x') }])
    for (let i = 0; i < 1024; i++) prepend()
    diagnostics.receive(report)
    const problems = diagnostics.of(opened)
    expect(problems.next(0, 1)).toMatchObject({ from: 1025, to: 1026 })
    prepend()
    diagnostics.receive(report)
    diagnostics.receive({ ...report, version: undefined, diagnostics: [] })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(problems.next(0, 1)).toMatchObject({ from: 1026, to: 1027 })
    documents.flush()
    diagnostics.receive({ ...report, version: document.version, diagnostics: [] })
    expect(problems.next(0, 1)).toBeNull()
  })

  it('stops moving diagnostic marks when the last user releases a file', async () => {
    const { opened, documents, document, edit } = await open('abc')
    const diagnostics = new Diagnostics(documents)
    const { marks } = diagnostics.of(opened)
    const apply = vi.spyOn(marks, 'apply')
    const other = documents.acquire(opened.uri, opened.languageId, document)
    documents.release(other)
    edit([0, 0, 'x'])
    expect(apply).toHaveBeenCalledOnce()
    documents.release(opened)
    const resumed = documents.acquire(opened.uri, opened.languageId, document)
    const current = vi.spyOn(diagnostics.of(resumed).marks, 'apply')
    edit([0, 0, 'y'])
    expect(current).toHaveBeenCalledOnce()
    expect(apply).toHaveBeenCalledOnce()
    documents.release(resumed)
  })

  it('changes no marks when the same problems come again', async () => {
    const { documents, opened, document, edit } = await open('one\ntwo')
    const diagnostics = new Diagnostics(documents)
    const { marks } = diagnostics.of(opened)
    const range = { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } }
    const receive = (message: string, severity: 1 | 2 = 1) => {
      documents.flush()
      const { version } = document
      diagnostics.receive({
        uri: opened.uri,
        version,
        diagnostics: [{ range, message, severity }]
      })
      return marks.version
    }
    const shown = receive('b')
    edit([0, 0, 'x'])
    expect(receive('other words')).toBe(shown)
    expect(diagnostics.of(opened).at(0, document.text.length)[0]!.diagnostic.message).toBe(
      'other words'
    )
    expect(receive('b', 2)).toBe(shown + 1)
    edit([0, 0, '\n'])
    expect(receive('b', 2)).toBe(shown + 2)
  })

  it('maps diagnostics through reused slots that grow and shrink across full log rotations', async () => {
    const { opened, documents, document } = await open('abc')
    const diagnostics = new Diagnostics(documents)
    const problems = diagnostics.of(opened)
    const range = { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } }
    const report = (version: number, message: string) =>
      diagnostics.receive({ uri: opened.uri, version, diagnostics: [{ range, message }] })
    const replace = (from: number, to: number, text: string) => ({
      from,
      to,
      insert: Text.of(text)
    })
    for (let i = 0; i < 1024; i++) document.apply([replace(0, 1, 'a')])
    documents.flush()
    const asked = opened.snapshot()
    for (let i = 0; i < 1024; i++) {
      const end = document.text.length
      document.apply([replace(0, 0, '😀'), replace(end, end, '!')])
    }
    documents.flush()
    report(asked.version, 'b')
    expect(problems.next(0, 1)).toMatchObject({ from: 2049, to: 2050 })
    expect(opened.offsetAt(asked, range.end)).toBe(2050)
    const middle = opened.snapshot()
    for (let i = 0; i < 1024; i++) document.apply([replace(0, 2, '')])
    expect(opened.offsetAt(middle, { line: 0, character: 2050 })).toBe(2)
    expect(problems.next(0, 1)).toMatchObject({ from: 1, to: 2 })
    documents.flush()
    report(document.version, 'current')
    report(middle.version, 'late')
    expect(problems.next(0, 1)?.diagnostic.message).toBe('current')
  })

  it('keeps eight sent texts and maps an outstanding request independently of acknowledgments', async () => {
    const { opened, documents, edit } = await open('abc')
    const asked = opened.snapshot()
    for (let i = 1; i <= 9; i++) {
      edit([0, 0, String(i)])
      documents.flush()
    }
    expect(opened.takeSent(1)).toBeNull()
    const oldest = opened.takeSent(2)!
    expect(oldest.text.toString()).toBe('21abc')
    expect(opened.takeSent(10)).toBeNull()
    expect(opened.takeSent(8)!.text.toString()).toBe('87654321abc')
    expect(opened.takeSent(7)).toBeNull()
    edit([0, 0, 'pending'])
    expect(opened.takeSent(undefined)!.text.toString()).toBe('987654321abc')
    expect(opened.offsetAt(asked, { line: 0, character: 1 })).toBe(17)
    documents.release(opened)
    expect(opened.takeSent(undefined)).toBeNull()
    expect(oldest.text.toString()).toBe('21abc')
    expect(asked.text.toString()).toBe('abc')
  })

  it('rejects a range replaced by different text of the same length', async () => {
    const { opened, edit } = await open('abcdef')
    const asked = opened.snapshot()
    edit([2, 3, 'X'])
    const range = { start: { line: 0, character: 1 }, end: { line: 0, character: 4 } }
    expect(changesFrom(opened, asked, [{ range, newText: 'BCD' }])).toBeNull()
  })

  it('keeps what was typed right behind the range of an edit', async () => {
    const { opened, edit } = await open('abcdef')
    const asked = opened.snapshot()
    edit([0, 0, '12'])
    edit([6, 6, '!'])
    const range = { start: { line: 0, character: 2 }, end: { line: 0, character: 4 } }
    const [change] = changesFrom(opened, asked, [{ range, newText: 'CD' }])!
    expect([change!.from, change!.to]).toEqual([4, 6])
  })

  it('closes a file when its last user is gone', async () => {
    const { server, documents, opened, document } = await open('{}')
    documents.acquire('file:///a.json', 'json', document)
    documents.release(opened)
    expect(server.methods()).not.toContain('textDocument/didClose')
    documents.release(opened)
    expect(server.methods().at(-1)).toBe('textDocument/didClose')
    document.edit({ changes: [{ from: 0, to: 0, insert: Text.of('x') }] })
    await vi.runAllTimersAsync()
    expect(server.methods().at(-1)).toBe('textDocument/didClose')
  })
})

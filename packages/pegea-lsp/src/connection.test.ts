import { EditorDocument, Text } from '@salpland/pegea/document'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { changesFrom, LspConnection, LspDocuments, type LspError } from '.'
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
    for (let count = 0; count < 1025; count++) edit([0, 0, 'x'])
    expect(opened.offsetAt(asked, { line: 0, character: 0 })).toBe(-1)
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

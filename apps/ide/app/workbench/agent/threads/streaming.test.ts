// @vitest-environment jsdom
import { createMemo, createSignal } from '@solidjs/signals'
import { flush } from 'solid-js'
import { expect, it, onTestFinished } from 'vitest'
import { createLifetime } from '~/shared/owner'
import type { AgentTranscriptMessage } from './threads'
import { growRows } from './transcript'
import { createActivityLine, createTranscript } from './projection'

/** A thread with this many turns, which counts how often one of its rows is looked at. */
function longThread(turns: number) {
  let reads = 0
  const row = (id: string, role: AgentTranscriptMessage['role'], text: string) => {
    const message: AgentTranscriptMessage = { id, role, text, createdAt: 1, status: 'done' }
    return new Proxy(message, {
      get: (target, key, receiver) => (reads++, Reflect.get(target, key, receiver))
    })
  }
  const rows = Array.from({ length: turns }, (_, turn) => [
    row(`prompt-${turn}`, 'user', 'Go on'),
    row(`tool-${turn}`, 'tool', 'cow.json'),
    row(`reply-${turn}`, 'assistant', 'Done.')
  ]).flat()
  return {
    rows: [...rows, row('prompt', 'user', 'And now?')],
    counted(act: () => void) {
      reads = 0
      act()
      return reads
    }
  }
}

it.each([10, 1000])('shows a streamed piece without looking at %s earlier turns', turns => {
  const thread = longThread(turns)
  const scope = createLifetime()
  onTestFinished(() => scope.dispose())
  const [growing, setGrowing] = createSignal<readonly AgentTranscriptMessage[]>([])
  let updates = 0
  const shown = scope.run(() => {
    const transcript = createTranscript(() => thread.rows, growing)
    const line = createActivityLine(() => thread.rows, growing)
    const list = createMemo(() => (updates++, transcript()))
    const text = createMemo(() => {
      const part = list().at(-1)?.parts.at(-1)
      return part?.type === 'text' ? part.text : ''
    })
    return { list, line, text }
  })!
  const write = (text: string) => {
    setGrowing(growRows(thread.rows, growing(), { type: 'text', id: 'new', text, mode: 'append' }))
    flush()
    shown.text()
    shown.line()
  }
  write('0')
  const before = updates
  const reply = shown.list().at(-1)
  expect(
    thread.counted(() => {
      for (let piece = 1; piece < 50; piece += 1) write(` ${piece}`)
    })
  ).toBe(0)
  // The list of messages stays as it is, and the last one updates in place.
  expect(updates).toBe(before)
  expect(shown.list().at(-1)).toBe(reply)
  expect(shown.text()).toMatch(/^0 1 2 .* 49$/)
  expect(shown.line()).toBe('Responding')
})

it('shows the same with and without the rows that grow apart', () => {
  const row = (
    id: string,
    role: AgentTranscriptMessage['role'],
    more: Partial<AgentTranscriptMessage> = {}
  ): AgentTranscriptMessage => ({ id, role, text: id, createdAt: 1, ...more })
  const tool = (id: string, toolName: string, status: 'running' | 'done' = 'done') =>
    row(id, 'tool', { toolName, status })
  const all = [
    row('early', 'assistant'),
    row('ask', 'user', { finishedAt: 123 }),
    tool('a.json', 'Read'),
    row('thought', 'thinking'),
    row('first', 'assistant'),
    tool('b.json', 'Read'),
    tool('ls', 'Bash', 'running'),
    row('again', 'thinking'),
    tool('c.json', 'Read'),
    row('last', 'assistant'),
    row('end', 'thinking')
  ]
  const scope = createLifetime()
  onTestFinished(() => scope.dispose())
  const show = (rows: AgentTranscriptMessage[], growing: AgentTranscriptMessage[]) =>
    scope.run(() => {
      const transcript = createTranscript(
        () => rows,
        () => growing
      )
      const line = createActivityLine(
        () => rows,
        () => growing
      )
      flush()
      return JSON.parse(JSON.stringify({ messages: transcript(), line: line() }))
    })
  for (let length = 1; length <= all.length; length += 1) {
    const rows = all.slice(0, length)
    const expected = show(rows, [])
    // Any row after the prompt can grow: one that is new, or one from before other steps.
    for (const row of rows.filter(entry => entry.role !== 'user')) {
      const unfinished = rows.map(entry => (entry === row ? { ...row, text: 'x' } : entry))
      const shown = show(unfinished, [row])
      expect(shown.messages, `${row.id} of ${length}`).toEqual(expected.messages)
      if (row.id !== 'early') expect(shown.line, `${row.id} of ${length}`).toBe(expected.line)
    }
    if (rows.at(-1)!.role !== 'user')
      expect(show(rows.slice(0, -1), rows.slice(-1)), `new of ${length}`).toEqual(expected)
  }
})

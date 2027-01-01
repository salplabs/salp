import { describe, expect, it } from 'vite-plus/test'
import { memoryProjectDraft } from '../../../../test/agentDrafts'
import { projectMap } from './context'
import { createAgentDraft } from '../changes/drafts'
import { foldWork, formatElapsed, workSummary, type OutcomePart } from './outcomes'
import { threadSection, threadStatus } from './threadStatus'
import type { AgentTranscriptMessage } from './threads'
import { executeIdeTool, type AgentWorkspace } from '../tools/tools'

const explore: OutcomePart = {
  type: 'explore',
  status: 'done',
  files: ['a.json', 'b.json'],
  searches: ['cow'],
  references: [],
  failed: 0,
  raw: []
}
const text = (value: string): OutcomePart => ({ type: 'text', text: value })
const message = (role: AgentTranscriptMessage['role']) =>
  ({ id: role, role, text: 'x', createdAt: 1 }) as AgentTranscriptMessage

describe('finished replies', () => {
  it('fold what was done and keep the last answer in view', () => {
    const fold = foldWork([text('Looking first.'), explore, text('Done.')])!
    expect(fold.answer).toEqual([text('Done.')])
    expect(workSummary(fold.work)).toBe('Read 2 files · 1 search')
  })

  it('stay open without work, and where they ended in work or a failure', () => {
    expect(foldWork([text('Just an answer.')])).toBeNull()
    expect(foldWork([text('Starting.'), explore])).toBeNull()
    expect(foldWork([explore, text('Almost.'), { type: 'error', text: 'Lost' }])).toBeNull()
  })

  it('name their duration in the largest two units', () => {
    expect([4_200, 65_000, 3_700_000].map(formatElapsed)).toEqual(['4s', '1m 05s', '1h 01m'])
  })
})

it('gives a thread the most urgent status that applies', () => {
  const run = {
    startedAt: 0,
    canSteer: false,
    steeringId: null,
    approval: null,
    approvals: 0,
    question: null
  }
  const thread = { messages: [message('user'), message('assistant')], finishedAt: 5, visitedAt: 1 }
  expect(threadStatus(thread, run)?.kind).toBe('working')
  expect(
    threadStatus(thread, {
      ...run,
      approval: { type: 'permission', requestId: 'a', tool: 'Bash', summary: '' }
    })?.kind
  ).toBe('approval')
  expect(threadStatus(thread, null)?.kind).toBe('done')
  expect(threadStatus({ ...thread, visitedAt: 5 }, null)).toBeNull()
  expect(threadStatus({ messages: [message('error')] }, null)?.kind).toBe('failed')
})

it('maps a project of any size in a bounded number of lines', () => {
  expect(projectMap(['config.json', 'BP/entities/a.json', 'BP/entities/b.json'])).toBe(
    "The project's 3 files, by folder:\nBP/entities/ 2\nconfig.json"
  )
  const wide = Array.from({ length: 500 }, (_, index) => `BP/entities/kind${index}/a.json`)
  const map = projectMap(wide)!
  expect(map.split('\n').length).toBeLessThanOrEqual(42)
  expect(map).toContain('BP/entities/ 500')
})

it('applies replacements in several files as one batch and reports only what they add', async () => {
  const files: Record<string, string> = { 'a.json': '{"speed": 1}', 'b.json': '{"speed": 1}' }
  const live = {
    readText: async (path: string) => files[path] ?? null,
    listFiles: async () => Object.keys(files)
  } as unknown as AgentWorkspace
  const old = { path: 'old.json', line: 1, severity: 'error' as const, message: 'Was there before' }
  const draft = createAgentDraft({
    live,
    draft: memoryProjectDraft(
      {
        live,
        lint: found => [
          old,
          ...(found.get('b.json') === '{"speed": 3}'
            ? [{ path: 'b.json', line: 1, severity: 'error' as const, message: 'Too fast' }]
            : [])
        ]
      },
      'thread'
    )
  })
  const result = await executeIdeTool(draft.workspace, 'ApplyEdits', {
    edits: [
      { path: 'a.json', old_string: '1', new_string: '2' },
      { path: 'b.json', old_string: '1', new_string: '3' }
    ]
  })
  expect(result.ok).toBe(true)
  expect(result.output).toContain('Too fast')
  expect(result.output).not.toContain(old.message)
  expect((await draft.changes()).map(entry => entry.after)).toEqual([
    '{"speed": 2}',
    '{"speed": 3}'
  ])
  // One edit that does not fit leaves its file alone, and the others need not be sent again.
  const partly = await executeIdeTool(draft.workspace, 'ApplyEdits', {
    edits: [
      { path: 'a.json', old_string: '2', new_string: '4' },
      { path: 'b.json', old_string: '3', new_string: '5' },
      { path: 'b.json', old_string: 'absent', new_string: '4' },
      { path: 'new.json', contents: '{}' }
    ]
  })
  expect(partly).toMatchObject({ ok: true, output: expect.stringContaining('edits[2] in b.json') })
  expect(await draft.workspace.readText('a.json')).toBe('{"speed": 4}')
  expect(await draft.workspace.readText('b.json')).toBe('{"speed": 3}')
  expect(await draft.workspace.readText('new.json')).toBe('{}')
  const missing = await executeIdeTool(draft.workspace, 'ApplyEdits', {
    edits: [{ path: 'b.json', old_string: 'absent', new_string: '4' }]
  })
  expect(missing).toMatchObject({
    ok: false,
    output: expect.stringContaining('Nothing was written')
  })
})

it('rejects a draft write when the user saved after the agent read the file', async () => {
  let disk = 'old'
  const live = {
    readText: async () => disk,
    listFiles: async () => ['a.txt']
  } as unknown as AgentWorkspace
  const draft = createAgentDraft({ live, draft: memoryProjectDraft({ live }, 'thread') })
  const source = await draft.workspace.readText('a.txt')
  disk = 'user saved'
  await expect(draft.workspace.writeText('a.txt', 'agent', { source })).rejects.toThrow(
    'a.txt changed'
  )
  expect(await draft.changes()).toEqual([])
  expect(await draft.workspace.readText('a.txt')).toBe('user saved')
  await draft.workspace.writeText('a.txt', 'updated', { source: disk })
  expect(await draft.workspace.readText('a.txt')).toBe('updated')
})

it('counts what commands changed in the folder as part of the turn', async () => {
  const live = {
    readText: async () => null,
    listFiles: async () => []
  } as unknown as AgentWorkspace
  const stored = memoryProjectDraft({ live }, 'thread')
  let command: string | null = null
  const draft = createAgentDraft({
    live,
    draft: {
      ...stored,
      async folder() {
        const { path } = await stored.folder()
        const taken = command ? [command] : []
        await stored.apply(taken.map(file => ({ kind: 'write', path: file, text: 'made' })))
        command = null
        return { path, taken }
      }
    }
  })
  draft.beginTurn('first')
  await draft.workspace.shellFolder!()
  command = 'a.json'
  // The turn may end before the folder has been read.
  const taking = draft.takeFolder()
  expect((await draft.turnChanges()).map(entry => entry.path)).toEqual(['a.json'])
  expect(await taking).toBe(true)
  expect(await draft.restore('first')).toBe(true)
  expect(await draft.changes()).toEqual([])
})

it('takes over what commands changed in a folder from an earlier session', async () => {
  const live = {
    readText: async () => null,
    listFiles: async () => []
  } as unknown as AgentWorkspace
  const stored = memoryProjectDraft({ live }, 'thread')
  const draft = createAgentDraft({
    live,
    draft: {
      ...stored,
      hasFolder: async () => true,
      async folder() {
        await stored.apply([{ kind: 'write', path: 'a.json', text: 'made' }])
        return { ...(await stored.folder()), taken: ['a.json'] }
      }
    }
  })
  draft.beginTurn('first')
  expect(await draft.takeFolder()).toBe(true)
  expect((await draft.turnChanges()).map(entry => entry.path)).toEqual(['a.json'])
})

it('reads only the files that changed since it last looked', async () => {
  const live = {
    readText: async () => null,
    listFiles: async () => []
  } as unknown as AgentWorkspace
  const draft = createAgentDraft({ live, draft: memoryProjectDraft({ live }, 'thread') })
  await draft.workspace.writeText('a.json', 'a')
  await draft.workspace.writeText('b.json', 'b')
  const [a, b] = await draft.changes()
  await draft.workspace.writeText('b.json', 'more')
  const after = await draft.changes()
  expect(after[0]).toBe(a)
  expect(after[1]).not.toBe(b)
  expect(after.map(entry => entry.after)).toEqual(['a', 'more'])
})

it('lists each thread by whether it waits for the user', () => {
  const failed = { kind: 'failed', label: 'Failed' } as const
  expect(threadSection({}, { kind: 'working', label: 'Working' }, true)).toBe('working')
  expect(threadSection({}, null, true)).toBe('needsYou')
  expect(threadSection({}, null, false)).toBe('done')
  expect(threadSection({ finishedAt: 1 }, { kind: 'done', label: 'Done' }, false)).toBe('done')
  expect(threadSection({ finishedAt: 1 }, failed, false)).toBe('needsYou')
  expect(threadSection({ finishedAt: 1, settledAt: 2 }, failed, false)).toBe('done')
  // Its next turn, and a question even in a settled thread, bring it back.
  expect(threadSection({ finishedAt: 3, settledAt: 2 }, failed, false)).toBe('needsYou')
  expect(threadSection({ settledAt: 9 }, { kind: 'question', label: '' }, false)).toBe('needsYou')
})

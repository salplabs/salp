import { describe, expect, it, vi } from 'vitest'
import { SALP_INSTRUCTIONS } from '@salplabs/agent-host/instructions'
import { clipContent, createMentionFiles, filterMentionPaths, turnContext } from './threads/context'
import { readNdjson } from './ndjson'
import { defaultModel, effortsFor, modelsFor } from './models'
import { sanitizeThread, titleFromPrompt } from './threads/threads'
import { applyAgentEvent } from './threads/transcript'
import { toMessageViews } from './threads/outcomes'

describe('agent models', () => {
  it('lists Claude Code aliases and Codex model ids', () => {
    expect(modelsFor('claude').map(model => model.id)).toContain('sonnet')
    expect(modelsFor('codex').map(model => model.id)).toContain('gpt-6.1-sol')
    expect(defaultModel('codex')).toBe('gpt-6.1-sol')
    expect(effortsFor('claude')).not.toContain('minimal')
    expect(effortsFor('codex')).not.toContain('minimal')
  })
})

describe('agent context', () => {
  it('describes the turn for the system prompt instead of wrapping the message', () => {
    expect(clipContent('a'.repeat(30), 10).truncated).toBe(true)
    const context = turnContext({
      nativeProject: false,
      activePath: 'BP/entities/cow.json',
      files: ['BP/entities/cow.json', 'RP/entity/cow.entity.json'],
      selection: { path: 'BP/entities/cow.json', text: '"minecraft:health": {}' }
    })!
    expect(context).not.toContain('This turn is read-only')
    expect(context).toContain('browser project')
    expect(context).toContain('The user is looking at BP/entities/cow.json.')
    expect(context).toContain('Files the user attached: RP/entity/cow.entity.json.')
    expect(context).toContain('Selected in BP/entities/cow.json:\n```\n"minecraft:health": {}\n```')
    // An editing turn in a native project with nothing open adds nothing at all.
    expect(
      turnContext({ nativeProject: true, activePath: null, files: [], selection: null })
    ).toBeNull()
    expect(SALP_INSTRUCTIONS.startsWith('You are running as Salp Agent')).toBe(true)
    expect(SALP_INSTRUCTIONS).toContain('LookupSchema')
    expect(SALP_INSTRUCTIONS).toContain('EditTexture')
  })

  it('ranks @mention paths and lists files once per open list, retrying after a failure', async () => {
    expect(filterMentionPaths(['BP/entities/cow.json', 'RP/texts/en_US.lang'], 'cow')).toEqual([
      'BP/entities/cow.json'
    ])
    const list = vi
      .fn<(signal: AbortSignal) => Promise<readonly string[]>>()
      .mockRejectedValueOnce(new Error('File index restarting'))
      .mockResolvedValue(['BP/entities/fox.json', 'BP/entities/cow.json'])
    const files = createMentionFiles(list)
    expect(await files.load('fox')).toEqual([])
    expect(await files.load('fox')).toEqual(['BP/entities/fox.json'])
    expect(await files.load('cow')).toEqual(['BP/entities/cow.json'])
    expect(list).toHaveBeenCalledTimes(2)
    const signal = list.mock.calls[1]![0]
    files.forget()
    expect(signal.aborted).toBe(true)
    await files.load('')
    expect(list).toHaveBeenCalledTimes(3)
  })
})

describe('agent transcript', () => {
  it('appends streamed text and replaces a Codex message by id', () => {
    const started = applyAgentEvent([], { type: 'text', id: 'a', text: 'Hel', mode: 'append' }, 1)
    const appended = applyAgentEvent(
      started,
      { type: 'text', id: 'a', text: 'lo', mode: 'append' },
      2
    )
    expect(appended).toEqual([{ id: 'a', role: 'assistant', text: 'Hello', createdAt: 1 }])
    const replaced = applyAgentEvent(
      appended,
      { type: 'text', id: 'a', text: 'Hello!', mode: 'replace' },
      3
    )
    expect(replaced[0]?.text).toBe('Hello!')
    const tool = applyAgentEvent(
      replaced,
      { type: 'tool', id: 't', name: 'Bash', summary: 'pwd', status: 'running' },
      4
    )
    const folded = toMessageViews(
      applyAgentEvent(
        tool,
        { type: 'tool', id: 't', name: 'Bash', summary: 'pwd', output: '/pack', status: 'done' },
        5
      )
    )
    expect(folded).toHaveLength(1)
    expect(folded[0]?.parts.map(part => part.type)).toEqual(['text', 'command'])
    expect(
      applyAgentEvent(
        tool,
        { type: 'tool', id: 't', name: 'Bash', summary: 'pwd', output: '/pack', status: 'done' },
        5
      )[1]
    ).toMatchObject({
      status: 'done',
      text: 'pwd\n/pack'
    })
  })

  it('keeps nested work and original timestamps when tools finish', () => {
    const parent = {
      type: 'tool',
      id: 'a',
      name: 'Agent',
      summary: 'Inspect',
      status: 'running'
    } as const
    const step = { ...parent, id: 'b', parentId: 'a', name: 'Read', summary: 'cow.json' }
    const started = applyAgentEvent([], parent, 1)
    const working = applyAgentEvent(started, step, 2)
    const read = applyAgentEvent(working, { ...step, status: 'done' }, 3)
    const finished = applyAgentEvent(read, { ...parent, output: 'Ready', status: 'done' }, 4)
    expect(started[0]?.steps).toBeUndefined()
    expect(working[0]?.steps?.[0]?.status).toBe('running')
    expect(finished[0]).toMatchObject({ createdAt: 1, steps: [{ createdAt: 2, status: 'done' }] })
    expect(toMessageViews(finished)[0]?.parts).toMatchObject([
      {
        type: 'agent',
        title: 'Inspect',
        report: 'Ready',
        steps: [{ type: 'explore', files: ['cow.json'] }]
      }
    ])
  })

  it('keeps stored threads and titles bounded', () => {
    expect(titleFromPrompt('  \nExplain the cow entity\nmore')).toBe('Explain the cow entity')
    const saved = sanitizeThread({
      id: 't',
      title: 'x'.repeat(200),
      provider: 'claude',
      model: 'sonnet',
      effort: 'medium',
      providerSessionId: null,
      sessionReady: false,
      createdAt: 1,
      updatedAt: 2,
      messages: [{ id: 'm', role: 'user', text: 'hi', createdAt: 1 }, { id: 'bad' }]
    })!
    expect(saved).toMatchObject({ title: 'x'.repeat(80), messages: [{ text: 'hi' }] })
    expect(saved.messages).toHaveLength(1)
    expect(sanitizeThread({ id: 'nope' })).toBeNull()
    expect(sanitizeThread({ ...saved, mode: 'full' })!.mode).toBe('full')
    expect(sanitizeThread({ ...saved, mode: 'plan' })).not.toHaveProperty('mode')
  })
})

describe('agent ndjson', () => {
  it('parses events split across chunks', async () => {
    const events: unknown[] = []
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder()
        controller.enqueue(
          encoder.encode('{"type":"text","id":"a","text":"Hi","mode":"replace"}\n{"type":')
        )
        controller.enqueue(encoder.encode('"done"}\n'))
        controller.close()
      }
    })
    await readNdjson(stream, event => events.push(event))
    expect(events.map(event => (event as { type: string }).type)).toEqual(['text', 'done'])
  })
})

// @vitest-environment jsdom
import { emptyProjectCapabilities } from '@salplabs/agent-host/capabilities'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { AgentEvent } from '@salplabs/agent-host/protocol'
import { updatePreference } from '~/settings/idePreferences'
import {
  closeAgents,
  resetAgent,
  setup,
  writableSetup,
  writes
} from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { fetchAgentStatus, streamAgentTurn, submitAgentTool, warmAgent } from '../client'
import { toOutcomeParts } from './outcomes'
import { createMemoryThreadStore, type ThreadStore } from './threadStore'
import { executeIdeTool, scopeAgentWorkspace } from '../tools/tools'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('a turn', () => {
  it('starts the provider while the message is written, with the settings the turn has', async () => {
    const { agent, id } = setup()
    agent.next.setDraft(id, ' ')
    agent.next.setDraft(id, 'M')
    agent.next.setDraft(id, 'Make')
    await flushPromises()
    expect(warmAgent).toHaveBeenCalledOnce()
    const { provider, model, effort, cwd, resumeSessionId, access, webSearch } =
      vi.mocked(warmAgent).mock.calls[0]![0]
    await agent.turns.submit(id)
    expect(vi.mocked(streamAgentTurn).mock.calls[0]![0]).toMatchObject({
      prompt: 'Make',
      ...{ provider, model, effort, cwd, resumeSessionId, access, webSearch }
    })
    agent.actions.setModel(id, 'custom')
    agent.actions.setModel(id, 'opus')
    agent.next.setDraft(id, 'Next')
    await flushPromises()
    expect(warmAgent).toHaveBeenCalledTimes(2)
  })

  it('asks for a suggestion only when set, and ends the turn before it arrives', async () => {
    const { agent, id } = setup()
    const wait = Promise.withResolvers<void>()
    vi.mocked(streamAgentTurn).mockImplementation(async (_request, emit) => {
      await emit({ type: 'done' })
      await wait.promise
      await emit({ type: 'suggestion', text: 'Now test it' })
    })
    await agent.turns.submit(id, 'Make it')
    expect(vi.mocked(streamAgentTurn).mock.calls[0]![0]).not.toHaveProperty('suggestions')
    updatePreference('agentSuggestions', true)
    await flushPromises()
    try {
      await agent.turns.submit(id, 'Again')
    } finally {
      updatePreference('agentSuggestions', false)
    }
    expect(vi.mocked(streamAgentTurn).mock.calls[1]![0]).toMatchObject({ suggestions: true })
    expect(agent.runs.findNow(id)).toBeUndefined()
    wait.resolve()
    await flushPromises()
    agent.next.useSuggestion(id)
    expect(agent.next.draftNow(id)).toBe('Now test it')
  })

  it('starts one turn for a double submit and sends the message exactly as typed', async () => {
    const { agent, id } = setup()
    const first = agent.turns.submit(id, 'Explain it')
    await agent.turns.submit(id, 'Explain it')
    await first
    await flushPromises()
    expect(streamAgentTurn).toHaveBeenCalledOnce()
    const request = vi.mocked(streamAgentTurn).mock.calls[0]![0]
    expect(request.prompt).toBe('Explain it')
    // What is open travels beside the prompt; the agent reads its live content with Read.
    expect(request.context).toContain('The user is looking at BP/entity.json.')
    expect(
      agent.threads.list.now[0]?.messages.filter(message => message.role === 'user')
    ).toHaveLength(1)
  })

  it('aborts on a project switch and ignores late requests, writes, and finalizers', async () => {
    const firstTurn = Promise.withResolvers<undefined>()
    const nextTurn = Promise.withResolvers<undefined>()
    let oldEmit!: (event: AgentEvent) => unknown
    let oldSignal!: AbortSignal
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (_request, emit, signal) => {
        oldEmit = emit
        oldSignal = signal
        await firstTurn.promise
      })
      .mockImplementationOnce(async () => nextTurn.promise)
    const stored = createMemoryThreadStore()
    const { agent, host, workspace, bridge, id } = setup(undefined, undefined, stored)
    const oldRun = agent.turns.submit(id, 'Old project')
    await flushPromises()
    host.projectKey = 'second'
    expect(oldSignal.aborted).toBe(true)
    expect(bridge.closeThreadTab).toHaveBeenCalledWith(id)
    expect(agent.threads.list.now).toEqual([])
    agent.actions.create()
    const newRun = agent.turns.submit(agent.threads.activeId.now!, 'New project')
    await flushPromises()
    await oldEmit({
      type: 'toolRequest',
      requestId: 'late',
      name: 'Write',
      input: { path: 'BP/entity.json', contents: 'bad' }
    })
    firstTurn.resolve(undefined)
    await oldRun
    expect(workspace.writeText).not.toHaveBeenCalled()
    expect(agent.runs.all.now.size).toBe(1)
    expect(agent.threads.list.now[0]?.messages.map(message => message.text)).toEqual([
      'New project'
    ])
    nextTurn.resolve(undefined)
    await newRun
    expect(agent.runs.all.now.size).toBe(0)
    await flushPromises()
    const texts = (project: string) =>
      [...stored.projects.get(project)!.values()].flatMap(thread =>
        thread.messages.map(message => message.text)
      )
    expect(texts('first')).toContain('Old project')
    expect(texts('second')).toEqual(['New project'])
  })

  it('keeps distinct submissions while the provider status is connecting', async () => {
    const { agent, id } = setup()
    await flushPromises()
    agent.providers.observe(null)
    const status = Promise.withResolvers<Awaited<ReturnType<typeof fetchAgentStatus>>>()
    vi.mocked(fetchAgentStatus).mockReturnValue(status.promise)
    const first = agent.turns.submit(id, 'First request')
    const second = agent.turns.submit(id, 'Second request')
    await vi.waitFor(() => expect(fetchAgentStatus).toHaveBeenCalledOnce())
    status.resolve({
      providers: [{ id: 'claude', label: 'Claude Code', available: true, detail: null }]
    })
    await Promise.all([first, second])
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    expect(vi.mocked(streamAgentTurn).mock.calls.map(([request]) => request.prompt)).toEqual([
      'First request',
      'Second request'
    ])
  })

  it('cancels an owned status refresh and ignores its late result after disposal', async () => {
    const { agent, bridge, close } = setup()
    const result = Promise.withResolvers<Awaited<ReturnType<typeof fetchAgentStatus>>>()
    vi.mocked(fetchAgentStatus).mockReturnValueOnce(result.promise)
    const refreshing = agent.providers.refresh()
    await vi.waitFor(() => expect(fetchAgentStatus).toHaveBeenCalledOnce())
    const signal = vi.mocked(fetchAgentStatus).mock.calls[0]![0]!
    const before = agent.providers.status.now
    close()
    expect(signal.aborted).toBe(true)
    result.resolve({ providers: [] })
    await refreshing
    expect(agent.providers.status.now).toBe(before)
    const tabs = bridge.openThreadTab.mock.calls.length
    agent.actions.create()
    agent.next.setDraft('__new__', 'retired')
    expect(bridge.openThreadTab).toHaveBeenCalledTimes(tabs)
    expect(warmAgent).not.toHaveBeenCalled()
  })

  it('does not write after a StrReplace read finishes in another project', async () => {
    const read = Promise.withResolvers<string | null>()
    let current = true
    const { workspace } = setup()
    workspace.readText = () => read.promise
    const result = executeIdeTool(
      scopeAgentWorkspace(workspace, () => current),
      'StrReplace',
      { path: 'BP/entity.json', old_string: 'old', new_string: 'new' }
    )
    current = false
    read.resolve('old')
    expect((await result).ok).toBe(false)
    expect(workspace.writeText).not.toHaveBeenCalled()
  })

  it('does not write when the project changes while a write reads its file', async () => {
    const read = Promise.withResolvers<string | null>()
    const { agent, host, workspace, id } = setup()
    vi.mocked(workspace.readText).mockImplementationOnce(() => read.promise)
    vi.mocked(streamAgentTurn).mockImplementationOnce(
      writes({ 'BP/entity.json': 'first project edit' })
    )
    const turn = agent.turns.submit(id, 'Edit the entity')
    await vi.waitFor(() => expect(workspace.readText).toHaveBeenCalledOnce())
    host.projectKey = 'second'
    read.resolve('first project original')
    await turn
    expect(workspace.writeText).not.toHaveBeenCalled()
    expect(submitAgentTool).not.toHaveBeenCalled()
    expect(agent.changes.list.now).toEqual([])
  })

  it('uses the discovered model effort instead of an unsupported saved effort', async () => {
    const { agent, id } = setup()
    agent.providers.status.now!.providers[0]!.models = [
      { id: 'sonnet', label: 'Sonnet', description: '', efforts: ['low'], defaultEffort: 'low' }
    ]
    agent.actions.setEffort(id, 'max')
    await agent.turns.submit(id, 'Explain the file')
    expect(vi.mocked(streamAgentTurn).mock.calls[0]?.[0].effort).toBe('low')
  })

  it('switches provider mid-thread and hands the transcript to the new session', async () => {
    const { agent, id } = setup()
    agent.providers.observe({
      providers: [
        { id: 'claude', label: 'Claude Code', available: true, detail: null },
        { id: 'codex', label: 'Codex', available: true, detail: null }
      ]
    })
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (_request, emit) => {
        await emit({ type: 'session', providerSessionId: 'claude-session' })
        await emit({ type: 'text', id: 'a', text: 'Fireflies spawn in forests.', mode: 'replace' })
      })
      .mockResolvedValueOnce(undefined)
    await agent.turns.submit(id, 'Where do fireflies spawn?')
    await flushPromises()
    agent.actions.setProvider(id, 'codex')
    const thread = agent.threads.list.now.find(entry => entry.id === id)!
    expect(thread).toMatchObject({
      provider: 'codex',
      session: null
    })
    await agent.turns.submit(id, 'Make them rarer')
    const request = vi.mocked(streamAgentTurn).mock.calls[1]![0]
    expect(request).toMatchObject({
      provider: 'codex',
      resumeSessionId: null,
      prompt: 'Make them rarer'
    })
    expect(request.context).toContain('Earlier in this conversation')
    expect(request.context).toContain('User: Where do fireflies spawn?')
    expect(request.context).toContain('Assistant: Fireflies spawn in forests.')
  })

  it('queues distinct submissions made while saved changes are loading', async () => {
    const loaded = Promise.withResolvers<Awaited<ReturnType<ThreadStore['load']>>>()
    const store = createMemoryThreadStore()
    store.load = () => loaded.promise
    const { agent, id } = setup(undefined, undefined, store)
    const finish = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(() => finish.promise)
      .mockResolvedValue(undefined)
    const first = agent.turns.submit(id, 'First request')
    const second = agent.turns.submit(id, 'Second request')
    loaded.resolve([])
    await flushPromises()
    expect(streamAgentTurn).toHaveBeenCalledOnce()
    expect(agent.next.queuedNow(id).map(entry => entry.text)).toEqual(['Second request'])
    finish.resolve(undefined)
    await Promise.all([first, second])
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
  })

  it('runs threads side by side, each in its own draft', async () => {
    const path = 'BP/items/gem.json'
    const files = { [path]: 'project' }
    const { agent, id } = writableSetup(files)
    agent.actions.create()
    const second = agent.threads.activeId.now!
    const finish = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (request, emit) => {
        await writes({ [path]: 'first' })(request, emit)
        await finish.promise
      })
      .mockImplementationOnce(async (request, emit) => {
        await writes({ [path]: 'second' })(request, emit)
        await emit({ type: 'permission', requestId: 'run', tool: 'Bash', summary: 'ls' })
        await finish.promise
      })
    const turns = [agent.turns.submit(id, 'Make a gem'), agent.turns.submit(second, 'Make another')]
    await vi.waitFor(() => expect(agent.changes.list.now).toHaveLength(2))
    expect(agent.changes.findNow(id)?.entries[0]?.after).toBe('first')
    expect(agent.changes.findNow(second)?.entries[0]?.after).toBe('second')
    expect(files[path]).toBe('project')
    expect(agent.states.statesNow().statuses).toMatchObject({
      [id]: { kind: 'working' },
      [second]: { kind: 'approval' }
    })
    agent.runs.stop(second)
    expect(agent.runs.findNow(id)).toBeDefined()
    finish.resolve(undefined)
    await Promise.all(turns)
    await flushPromises()
    expect(agent.runs.all.now.size).toBe(0)
  })
})

it('captures project capabilities once after turn admission and forwards their readiness to the host', async () => {
  const { agent, id, workspace } = setup()
  const capabilities = {
    ...emptyProjectCapabilities('unavailable'),
    project: { state: 'ready' as const },
    analysis: { state: 'pending' as const }
  }
  workspace.capabilities = vi.fn(async () => capabilities)
  await agent.turns.submit(id, 'Inspect it')
  expect(workspace.capabilities).toHaveBeenCalledOnce()
  expect(vi.mocked(streamAgentTurn).mock.calls[0]?.[0].capabilities).toEqual(capabilities)
})

it('retires a pending capability snapshot before starting a provider after a project change', async () => {
  const { agent, id, workspace, host } = setup()
  const capture = Promise.withResolvers<ReturnType<typeof emptyProjectCapabilities>>()
  workspace.capabilities = () => capture.promise
  const sending = agent.turns.submit(id, 'Inspect it')
  await flushPromises()
  host.projectKey = 'second'
  capture.resolve(emptyProjectCapabilities('unavailable'))
  await sending
  expect(streamAgentTurn).not.toHaveBeenCalled()
})

it('ignores a suggestion from before the latest completed turn', async () => {
  const { agent, id } = setup()
  const wait = Promise.withResolvers<void>()
  vi.mocked(streamAgentTurn)
    .mockImplementationOnce(async (_, emit) => {
      await emit({ type: 'done' })
      await wait.promise
      await emit({ type: 'suggestion', text: 'Old suggestion' })
    })
    .mockImplementationOnce(async (_, emit) => {
      await emit({ type: 'done' })
      await emit({ type: 'suggestion', text: 'New suggestion' })
    })
  updatePreference('agentSuggestions', true)
  await flushPromises()
  try {
    await agent.turns.submit(id, 'First')
    await agent.turns.submit(id, 'Second')
    wait.resolve()
    await flushPromises()
    agent.next.useSuggestion(id)
    expect(agent.next.draftNow(id)).toBe('New suggestion')
  } finally {
    updatePreference('agentSuggestions', false)
  }
})

it('shows unfamiliar provider tool names as ordinary actions', async () => {
  const { agent, id } = setup()
  vi.mocked(streamAgentTurn).mockImplementationOnce(async (_, emit) => {
    await emit({
      type: 'tool',
      name: '__proto__',
      id: 'step',
      status: 'done',
      summary: 'Completed'
    })
  })
  await agent.turns.submit(id, 'Use the provider tool')
  const rows = agent.threads.findNow(id)!.messages
  expect(toOutcomeParts(rows, 1)).toMatchObject([
    { type: 'action', name: '__proto__', icon: 'wrench' }
  ])
})

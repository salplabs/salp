import { emptyProjectCapabilities } from '@salplabs/agent-host/capabilities'
// @vitest-environment jsdom
import { flushPromises, mountOwner } from '../../../test/owner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { useToast } from '~/composables/useToast'
import type { SidebarHost } from '~/shared/sidebarHost'
import type { AgentEvent } from '@salplabs/agent-host/protocol'
import type { AgentWorkspace } from './tools'
import { executeIdeTool, scopeAgentWorkspace } from './tools'
import { createAgentController, type AgentController } from './useAgentSidebar'
import { withDrafts, type DraftStore, type MemoryDraftOptions } from '../../../test/agentDrafts'
import { createMemoryToolImageStore, type ToolImageStore } from './toolImageStore'
import { createMemoryThreadStore, type ThreadStore } from './threadStore'
import { createAgentThread } from './threads'
import { threadReference } from './references'
import { updatePreference } from '~/utils/idePreferences'
import {
  decideAgentPermission,
  fetchAgentStatus,
  streamAgentTurn,
  steerAgentTurn,
  submitAgentTool,
  warmAgent,
  answerAgentInput
} from './client'

vi.mock('./client', () => ({
  fetchAgentStatus: vi.fn(),
  streamAgentTurn: vi.fn(),
  warmAgent: vi.fn(async () => {}),
  steerAgentTurn: vi.fn(),
  submitAgentTool: vi.fn(),
  decideAgentPermission: vi.fn(),
  answerAgentInput: vi.fn(),
  signInAgent: vi.fn(),
  fetchAgentLimits: vi.fn(async () => ({}))
}))

const mounted: ReturnType<typeof mountOwner>[] = []
function setup(
  read = async () => '{}',
  imageStore: ToolImageStore = createMemoryToolImageStore(),
  threadStore: ThreadStore = createMemoryThreadStore(),
  draftStore: DraftStore = new Map()
) {
  const projectListeners = new Set<() => void>()
  let projectKey = 'first'
  const host = {
    get projectKey() {
      return projectKey
    },
    set projectKey(value: string) {
      projectKey = value
      for (const listener of projectListeners) listener()
    },
    subscribeProjectChange(listener: () => void) {
      projectListeners.add(listener)
      return () => projectListeners.delete(listener)
    },
    projectPath: null,
    activePath: 'BP/entity.json',
    editorSelection: () => null,
    readText: read,
    listProjectFiles: () => [],
    openFile: vi.fn(),
    worktreeChanged: vi.fn(),
    refreshGitStatus: vi.fn(),
    withDirtyGuard: vi.fn(async (action: () => Promise<void>) => {
      await action()
      return true
    }),
    withFileGuard: vi.fn(async () => true)
  } as unknown as SidebarHost & { projectKey: string }
  const workspace: AgentWorkspace = {
    readText: vi.fn(read),
    listDirectory: vi.fn(async () => []),
    listFiles: vi.fn(async () => []),
    search: vi.fn(async () => []),
    writeBytes: vi.fn(async () => {}),
    writeText: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    diagnostics: async () => [],
    build: vi.fn(async () => ''),
    gitStatus: vi.fn(async () => ''),
    gitDiff: vi.fn(async () => '')
  }
  const lint = vi.fn<NonNullable<MemoryDraftOptions['lint']>>(() => [])
  const project = withDrafts({
    live: workspace,
    store: draftStore,
    project: () => projectKey,
    lint
  })
  /** Builds use one draft at a time, as the page does it. */
  let tested: string | null = null
  const bridge = {
    openThreadTab: vi.fn(),
    closeThreadTab: vi.fn(),
    retitleThreadTab: vi.fn(),
    drafts: {
      current: () => tested,
      shown: () => tested,
      move: vi.fn((draft: { id: string }) => void (tested = draft.id)),
      test: vi.fn(async (draft: { id: string }) => void (tested = draft.id)),
      changed: vi.fn(),
      stop: vi.fn(async () => void (tested = null))
    }
  }
  let agent!: AgentController
  mounted.push(
    mountOwner(() => {
      agent = createAgentController(host, bridge, project, imageStore, threadStore)
    })
  )
  agent.observeHostStatus({
    providers: [{ id: 'claude', label: 'Claude Code', available: true, detail: null }]
  })
  agent.newThread()
  return {
    agent,
    host,
    workspace,
    lint,
    draftStore,
    bridge,
    project,
    id: agent.snapshot().activeId!
  }
}

/** Reopening with the stores of an earlier setup finds its threads and drafts again. */
function writableSetup(
  files: Record<string, string>,
  stores: { threads?: ThreadStore; drafts?: DraftStore } = {}
) {
  const read = async (path?: string) => (path && path in files ? files[path]! : null) as string
  const context = setup(read as () => Promise<string>, undefined, stores.threads, stores.drafts)
  vi.mocked(context.workspace.listFiles).mockImplementation(async () => Object.keys(files))
  vi.mocked(context.workspace.readText).mockImplementation(async path => files[path] ?? null)
  vi.mocked(context.workspace.writeText).mockImplementation(async (path, contents) => {
    files[path] = contents
  })
  vi.mocked(context.workspace.remove).mockImplementation(async path => {
    Reflect.deleteProperty(files, path)
  })
  return context
}

/** A turn that writes these files and ends. */
const writes =
  (files: Record<string, string>, requestId = (path: string) => path) =>
  async (_request: unknown, emit: (event: AgentEvent) => unknown) => {
    for (const [path, contents] of Object.entries(files))
      await emit({
        type: 'toolRequest',
        requestId: requestId(path),
        name: 'Write',
        input: { path, contents }
      })
  }

beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
  vi.mocked(fetchAgentStatus).mockResolvedValue({ providers: [] })
  vi.mocked(submitAgentTool).mockResolvedValue()
  vi.mocked(decideAgentPermission).mockResolvedValue()
})
afterEach(() => {
  useToast().clear()
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
})

describe('agent turn lifecycle', () => {
  it('passes external attachments into the turn and serves their content through Read', async () => {
    const { agent, id, host } = setup()
    const file = {
      id: 'external',
      name: 'notes.txt',
      read: async () => new TextEncoder().encode('Reference details'),
      write: vi.fn()
    }
    agent.attachFiles(id, [file, file])
    const [path] = agent.mentionsOf(id)
    expect(agent.mentionsOf(id)).toHaveLength(1)
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (request, emit) => {
      expect(request.context).toContain(path)
      expect(request.context).toContain('Use the Salp Read tool')
      await emit({ type: 'toolRequest', requestId: 'attachment', name: 'Read', input: { path } })
    })
    await agent.submit(id, 'Use this reference')
    expect(submitAgentTool).toHaveBeenCalledWith(
      'attachment',
      true,
      expect.stringContaining('Reference details'),
      undefined,
      expect.objectContaining({ version: 1 })
    )
    expect(agent.mentionsOf(id)).toEqual([])
    host.projectKey = 'second'
    expect(agent.snapshot().mentionMap).toEqual({})
  })

  it('links native files already inside the project by their existing relative path', () => {
    const { agent, id, host } = setup()
    Object.defineProperty(host, 'projectPath', { value: '/project' })
    agent.attachFiles(id, [
      {
        id: 'internal',
        name: 'fox.json',
        path: '/project/BP/fox.json',
        read: vi.fn(),
        write: vi.fn()
      }
    ])
    expect(agent.mentionsOf(id)).toEqual(['BP/fox.json'])
  })

  it('starts the provider while the message is written, with the settings the turn has', async () => {
    const { agent, id } = setup()
    agent.setDraft(id, ' ')
    agent.setDraft(id, 'M')
    agent.setDraft(id, 'Make')
    await flushPromises()
    expect(warmAgent).toHaveBeenCalledOnce()
    const { provider, model, effort, cwd, resumeSessionId, access, webSearch } =
      vi.mocked(warmAgent).mock.calls[0]![0]
    await agent.submit(id)
    expect(vi.mocked(streamAgentTurn).mock.calls[0]![0]).toMatchObject({
      prompt: 'Make',
      ...{ provider, model, effort, cwd, resumeSessionId, access, webSearch }
    })
    agent.setModel(id, 'custom')
    agent.setModel(id, 'opus')
    agent.setDraft(id, 'Next')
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
    await agent.submit(id, 'Make it')
    expect(vi.mocked(streamAgentTurn).mock.calls[0]![0]).not.toHaveProperty('suggestions')
    updatePreference('agentSuggestions', true)
    await flushPromises()
    try {
      await agent.submit(id, 'Again')
    } finally {
      updatePreference('agentSuggestions', false)
    }
    expect(vi.mocked(streamAgentTurn).mock.calls[1]![0]).toMatchObject({ suggestions: true })
    expect(agent.snapshot().runs[id]).toBeUndefined()
    wait.resolve()
    await flushPromises()
    agent.useSuggestion(id)
    expect(agent.draftOf(id)).toBe('Now test it')
  })

  it('starts one turn for a double submit and sends the message exactly as typed', async () => {
    const { agent, id } = setup()
    const first = agent.submit(id, 'Explain it')
    await agent.submit(id, 'Explain it')
    await first
    await flushPromises()
    expect(streamAgentTurn).toHaveBeenCalledOnce()
    const request = vi.mocked(streamAgentTurn).mock.calls[0]![0]
    expect(request.prompt).toBe('Explain it')
    // What is open travels beside the prompt; the agent reads its live content with Read.
    expect(request.context).toContain('The user is looking at BP/entity.json.')
    expect(
      agent.snapshot().threads[0]?.messages.filter(message => message.role === 'user')
    ).toHaveLength(1)
  })

  function steeringTurn(agent: AgentController, id: string) {
    agent.setProvider(id, 'codex')
    agent.observeHostStatus({
      providers: [{ id: 'codex', label: 'Codex', available: true, detail: null }]
    })
    const turn = Promise.withResolvers<undefined>()

    let send!: (event: AgentEvent) => unknown
    const stream: typeof streamAgentTurn = async (_request, next) => {
      send = next
      await turn.promise
    }
    return { turn, stream, emit: (event: AgentEvent) => send(event) }
  }

  it('sends only the selected queued prompt into a capable active turn, after its acknowledgement', async () => {
    const { agent, id } = setup()
    const { turn, stream, emit } = steeringTurn(agent, id)
    const acknowledgement = Promise.withResolvers<boolean>()
    vi.mocked(streamAgentTurn).mockImplementation(stream)
    vi.mocked(steerAgentTurn).mockReturnValue(acknowledgement.promise)
    const running = agent.submit(id, 'Initial task')
    await flushPromises()
    await agent.submit(id, 'Queued first')
    await agent.submit(id, 'Queued second')
    expect(agent.canSteer(id)).toBe(false)
    await emit({ type: 'capabilities', steering: true })
    const entry = agent.queuedEntriesOf(id)[1]!
    const sending = agent.steer(id, entry.id)
    expect(agent.snapshot().runs[id]?.steeringId).toBe(entry.id)
    expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual([
      'Queued first',
      'Queued second'
    ])
    expect(await agent.steer(id, entry.id)).toBe(false)
    agent.unqueue(id, 1)
    expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual([
      'Queued first',
      'Queued second'
    ])
    acknowledgement.resolve(true)
    expect(await sending).toBe(true)
    expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual(['Queued first'])
    expect(
      agent
        .snapshot()
        .threads[0]!.messages.filter(message => message.role === 'user')
        .map(message => message.text)
    ).toEqual(['Initial task', 'Queued second'])
    expect(vi.mocked(steerAgentTurn).mock.calls[0]![0]).toMatchObject({
      clientTurnId: vi.mocked(streamAgentTurn).mock.calls[0]![0].clientTurnId,
      messageId: entry.id,
      prompt: 'Queued second'
    })
    expect(streamAgentTurn).toHaveBeenCalledOnce()
    agent.stop()
    turn.resolve(undefined)
    await running
  })

  it('preserves the queue on rejected steering and aborts stale project acknowledgement', async () => {
    const stored = createMemoryThreadStore()
    const { agent, host, id } = setup(undefined, undefined, stored)
    const { turn, stream, emit } = steeringTurn(agent, id)
    vi.mocked(streamAgentTurn).mockImplementation(stream)
    const running = agent.submit(id, 'Initial task')
    await flushPromises()
    await emit({ type: 'capabilities', steering: true })
    await agent.submit(id, 'Keep queued')
    const entry = agent.queuedEntriesOf(id)[0]!
    vi.mocked(steerAgentTurn).mockResolvedValueOnce(false)
    expect(await agent.steer(id, entry.id)).toBe(false)
    expect(agent.queuedEntriesOf(id)[0]).toBe(entry)
    const acknowledgement = Promise.withResolvers<boolean>()
    vi.mocked(steerAgentTurn).mockReturnValueOnce(acknowledgement.promise)
    const sending = agent.steer(id, entry.id)
    const signal = vi.mocked(steerAgentTurn).mock.calls.at(-1)![1]
    host.projectKey = 'replacement'
    expect(signal.aborted).toBe(true)
    acknowledgement.resolve(true)
    expect(await sending).toBe(false)
    expect(agent.snapshot().threads).toEqual([])
    turn.resolve(undefined)
    await running
    await flushPromises()
    expect(stored.projects.get('first')?.has(id)).toBe(true)
    expect(stored.projects.get('replacement')?.size ?? 0).toBe(0)
  })

  it('rejects steering when the canonical project changed before its owner event', async () => {
    const { agent, host, id } = setup()
    const { turn, stream, emit } = steeringTurn(agent, id)
    vi.mocked(streamAgentTurn).mockImplementation(stream)
    const running = agent.submit(id, 'Initial task')
    await flushPromises()
    await emit({ type: 'capabilities', steering: true })
    await agent.submit(id, 'Next task')
    const entry = agent.queuedEntriesOf(id)[0]!
    Object.defineProperty(host, 'projectKey', {
      configurable: true,
      get: () => 'replacement-without-event'
    })
    expect(agent.canSteer(id)).toBe(false)
    expect(await agent.steer(id, entry.id)).toBe(false)
    expect(steerAgentTurn).not.toHaveBeenCalled()
    agent.stop()
    turn.resolve(undefined)
    await running
  })

  it.each([true, false])(
    'waits for steering acknowledgement before draining a completed turn, accepted=%s',
    async accepted => {
      const { agent, id } = setup()
      const { turn, stream, emit } = steeringTurn(agent, id)
      const acknowledgement = Promise.withResolvers<boolean>()
      vi.mocked(streamAgentTurn).mockImplementationOnce(stream).mockResolvedValue(undefined)
      vi.mocked(steerAgentTurn).mockReturnValue(acknowledgement.promise)
      const running = agent.submit(id, 'Initial task')
      await flushPromises()
      await emit({ type: 'capabilities', steering: true })
      await agent.submit(id, 'Next task')
      const sending = agent.steer(id, agent.queuedEntriesOf(id)[0]!.id)
      turn.resolve(undefined)
      await flushPromises()
      expect(streamAgentTurn).toHaveBeenCalledOnce()
      acknowledgement.resolve(accepted)
      expect(await sending).toBe(accepted)
      await running
      await flushPromises()
      expect(streamAgentTurn).toHaveBeenCalledTimes(accepted ? 1 : 2)
      expect(agent.queuedEntriesOf(id)).toEqual([])
      expect(
        agent
          .snapshot()
          .threads[0]!.messages.filter(message => message.role === 'user')
          .map(message => message.text)
      ).toEqual(['Initial task', 'Next task'])
    }
  )

  it('retains normal queue behavior for a provider without active-turn steering', async () => {
    const { agent, id } = setup()
    const turn = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn).mockReturnValue(turn.promise)
    const running = agent.submit(id, 'Initial task')
    await flushPromises()
    await agent.submit(id, 'Next task')
    expect(agent.canSteer(id)).toBe(false)
    expect(await agent.steer(id, agent.queuedEntriesOf(id)[0]!.id)).toBe(false)
    expect(steerAgentTurn).not.toHaveBeenCalled()
    expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual(['Next task'])
    agent.stop()
    turn.resolve(undefined)
    await running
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
    const oldRun = agent.submit(id, 'Old project')
    await flushPromises()
    host.projectKey = 'second'
    expect(oldSignal.aborted).toBe(true)
    expect(bridge.closeThreadTab).toHaveBeenCalledWith(id)
    expect(agent.snapshot().threads).toEqual([])
    agent.newThread()
    const newRun = agent.submit(agent.snapshot().activeId!, 'New project')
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
    expect(agent.snapshot().running).toBe(true)
    expect(agent.snapshot().threads[0]?.messages.map(message => message.text)).toEqual([
      'New project'
    ])
    nextTurn.resolve(undefined)
    await newRun
    expect(agent.snapshot().running).toBe(false)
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
    agent.observeHostStatus(null)
    const status = Promise.withResolvers<Awaited<ReturnType<typeof fetchAgentStatus>>>()
    vi.mocked(fetchAgentStatus).mockReturnValue(status.promise)
    const first = agent.submit(id, 'First request')
    const second = agent.submit(id, 'Second request')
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
    const { agent } = setup()
    const result = Promise.withResolvers<Awaited<ReturnType<typeof fetchAgentStatus>>>()
    vi.mocked(fetchAgentStatus).mockReturnValueOnce(result.promise)
    const refreshing = agent.refreshStatus()
    await vi.waitFor(() => expect(fetchAgentStatus).toHaveBeenCalledOnce())
    const signal = vi.mocked(fetchAgentStatus).mock.calls[0]![0]!
    const before = agent.snapshot().hostStatus
    mounted.at(-1)!.unmount()
    expect(signal.aborted).toBe(true)
    result.resolve({ providers: [] })
    await refreshing
    expect(agent.snapshot().hostStatus).toBe(before)
    agent.newThread()
    agent.setDraft('__new__', 'retired')
    expect(agent.draftOf('__new__')).toBe('')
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
    const turn = agent.submit(id, 'Edit the entity')
    await vi.waitFor(() => expect(workspace.readText).toHaveBeenCalledOnce())
    host.projectKey = 'second'
    read.resolve('first project original')
    await turn
    expect(workspace.writeText).not.toHaveBeenCalled()
    expect(submitAgentTool).not.toHaveBeenCalled()
    expect(agent.snapshot().changesets).toEqual([])
  })

  it('keeps tool images across a reload, loading them when the thread is shown, and forgets deleted threads', async () => {
    const images = createMemoryToolImageStore()
    const { agent, host, id } = setup(undefined, images)
    const image = { mimeType: 'image/png' as const, data: 'iVBORw0KGgo=' }
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
      await emit({
        type: 'tool',
        id: 'view',
        name: 'ViewImage',
        summary: 'RP/pack_icon.png',
        status: 'running'
      })
      await emit({
        type: 'tool',
        id: 'view',
        name: 'ViewImage',
        summary: 'RP/pack_icon.png',
        output: '16×16 px',
        images: [image],
        status: 'done'
      })
    })
    await agent.submit(id, 'Look at the pack icon')
    await flushPromises()
    expect([...images.records.values()]).toEqual([
      { threadId: id, messageId: 'view', images: [image] }
    ])
    // A reload restores the thread from its store, without images.
    host.projectKey = 'second'
    host.projectKey = 'first'
    await flushPromises()
    expect(
      agent.snapshot().threads[0]!.messages.find(message => message.id === 'view')
    ).toMatchObject({ imageCount: 1 })
    agent.openThread(id)
    await flushPromises()
    expect(
      agent.snapshot().threads[0]!.messages.find(message => message.id === 'view')?.images
    ).toEqual([image])
    await images.save('first', 'deleted-thread', 'view', [image])
    host.projectKey = 'second'
    // Its tab is on screen before the thread has loaded again.
    agent.showPane(id)
    host.projectKey = 'first'
    await flushPromises()
    expect(
      agent.snapshot().threads[0]!.messages.find(message => message.id === 'view')?.images
    ).toEqual([image])
    expect([...images.records.values()].map(record => record.threadId)).toEqual([id])
  })

  it('answers an agent question through its pending request and clears it on stop', async () => {
    const { agent, id } = setup()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
      await emit({
        type: 'input',
        requestId: 'question',
        questions: [{ id: 'namespace', question: 'Which namespace?', secret: false, options: [] }]
      })
      expect(agent.snapshot().question?.requestId).toBe('question')
      agent.setQuestionAnswers('question', { namespace: 'for' })
      agent.setQuestionAnswers('another', { namespace: 'ignored' })
      expect(agent.snapshot().questionDrafts.question).toEqual({ namespace: 'for' })
      await agent.answerQuestion({ namespace: { answers: ['forest'] } })
      expect(agent.snapshot().questionDrafts.question).toBeUndefined()
      expect(answerAgentInput).toHaveBeenCalledWith('question', {
        namespace: { answers: ['forest'] }
      })
      expect(agent.snapshot().question).toBeNull()
    })
    await agent.submit(id, 'Plan a firefly')
  })

  it('retires only the resolved question and never submits a skipped answer as a choice', async () => {
    const { agent, id } = setup()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
      await emit({
        type: 'input',
        requestId: 'old',
        questions: [{ id: 'namespace', question: 'Namespace?', secret: false, options: [] }]
      })
      await emit({
        type: 'input',
        requestId: 'current',
        questions: [{ id: 'namespace', question: 'Namespace?', secret: false, options: [] }]
      })
      await emit({ type: 'inputResolved', requestId: 'old', status: 'expired' })
      expect(agent.snapshot().question?.requestId).toBe('current')
      await emit({ type: 'inputResolved', requestId: 'unrelated', status: 'cancelled' })
      expect(agent.snapshot().question?.requestId).toBe('current')
      await agent.answerQuestion({ status: 'skipped' })
      expect(answerAgentInput).toHaveBeenCalledWith('current', { status: 'skipped' })
      expect(agent.snapshot().question).toBeNull()
    })
    await agent.submit(id, 'Ask for a preference')
  })

  it('uses the discovered model effort instead of an unsupported saved effort', async () => {
    const { agent, id } = setup()
    agent.snapshot().hostStatus!.providers[0]!.models = [
      { id: 'sonnet', label: 'Sonnet', description: '', efforts: ['low'], defaultEffort: 'low' }
    ]
    agent.setEffort(id, 'max')
    await agent.submit(id, 'Explain the file')
    expect(vi.mocked(streamAgentTurn).mock.calls[0]?.[0].effort).toBe('low')
  })

  it('answers every waiting approval when the thread gets full access', async () => {
    const { agent, id } = setup()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
      for (const requestId of ['one', 'two', 'three'])
        await emit({ type: 'permission', requestId, tool: 'Bash', summary: requestId })
      agent.setMode(id, 'full')
      await flushPromises()
      expect(agent.snapshot().approvals).toHaveLength(0)
    })
    await agent.submit(id, 'Run these')
    expect(vi.mocked(decideAgentPermission).mock.calls).toEqual([
      ['one', true],
      ['two', true],
      ['three', true]
    ])
  })

  it('queues simultaneous approvals and preserves project-path guards on IDE calls', async () => {
    const { agent, workspace, id } = setup()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
      await emit({ type: 'permission', requestId: 'one', tool: 'Bash', summary: 'one' })
      await emit({ type: 'permission', requestId: 'two', tool: 'Bash', summary: 'two' })
      expect(agent.snapshot().approvals).toHaveLength(2)
      await agent.decidePermission(false)
      expect(agent.snapshot().pending?.requestId).toBe('two')
      await agent.decidePermission(true)
      await emit({
        type: 'toolRequest',
        requestId: 'write',
        name: 'Write',
        input: { path: '../entity.json', contents: 'bad' }
      })
    })
    await agent.submit(id, 'Read this')
    expect(decideAgentPermission).toHaveBeenNthCalledWith(1, 'one', false)
    expect(decideAgentPermission).toHaveBeenNthCalledWith(2, 'two', true)
    expect(workspace.writeText).not.toHaveBeenCalled()
    expect(submitAgentTool).toHaveBeenCalledWith(
      'write',
      false,
      expect.any(String),
      undefined,
      expect.objectContaining({
        version: 1,
        error: expect.objectContaining({ code: 'PATH_OUTSIDE_PROJECT' })
      })
    )
  })
})

describe('agent changesets', () => {
  it('holds writes in the thread’s draft until they are kept', async () => {
    const files: Record<string, string> = { 'BP/entities/cow.json': 'old' }
    const { agent, id, host } = writableSetup(files)
    vi.mocked(streamAgentTurn).mockImplementationOnce(
      writes({ 'BP/entities/cow.json': 'new', 'RP/entity/cow.entity.json': '{}' })
    )
    await agent.submit(id, 'Change the cow')
    await flushPromises()
    const changeset = agent.changesetFor(id)!
    expect(changeset.entries.map(entry => entry.path)).toEqual([
      'BP/entities/cow.json',
      'RP/entity/cow.entity.json'
    ])
    expect(changeset.verification.state).toBe('clean')
    expect(agent.snapshot().touchedPaths.has('BP/entities/cow.json')).toBe(true)
    expect(files).toEqual({ 'BP/entities/cow.json': 'old' })
    await agent.acceptChanges(changeset.id, ['BP/entities/cow.json'])
    expect(files).toEqual({ 'BP/entities/cow.json': 'new' })
    expect(agent.changesetFor(id)?.entries.map(entry => entry.path)).toEqual([
      'RP/entity/cow.entity.json'
    ])
    expect(host.worktreeChanged).toHaveBeenCalled()
    expect(agent.snapshot().kept).toEqual([id])
    await agent.rejectChanges(agent.changesetFor(id)!.id)
    expect(files).toEqual({ 'BP/entities/cow.json': 'new' })
    expect(agent.changesetFor(id)).toBeNull()
  })

  it('asks before keeping another spelling of a dirty file', async () => {
    const files = { 'pig.json': 'saved' }
    const { agent, id, host } = writableSetup(files)
    Object.assign(host, { openEditors: [{ path: 'pig.json', dirty: true }] })
    vi.mocked(host.withFileGuard).mockResolvedValueOnce(false)
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'Pig.json': 'agent' }))
    await agent.submit(id, 'Change the pig')
    await flushPromises()
    await agent.acceptChanges(agent.changesetFor(id)!.id, ['Pig.json'])
    expect(vi.mocked(host.withFileGuard).mock.calls.map(([paths]) => paths)).toEqual([['pig.json']])
    expect(files).toEqual({ 'pig.json': 'saved' })
    expect(agent.changesetFor(id)?.entries[0]?.path).toBe('Pig.json')
  })

  it('leaves a file the user changed too in the draft until a side is chosen', async () => {
    const path = 'BP/items/gem.json'
    const files: Record<string, string> = {}
    const { agent, id } = writableSetup(files)
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ [path]: 'agent' }))
    await agent.submit(id, 'Add a gem')
    await flushPromises()
    files[path] = 'user'
    await agent.acceptChanges(agent.changesetFor(id)!.id)
    expect(files[path]).toBe('user')
    expect(agent.changesetFor(id)?.entries[0]?.conflict).toContain('same lines')
    await agent.acceptChanges(agent.changesetFor(id)!.id, [path], 'draft')
    expect(files[path]).toBe('agent')
    expect(agent.changesetFor(id)).toBeNull()
  })

  it('reports nothing into a different project when it switches while keeping', async () => {
    const path = 'BP/items/gem.json'
    const files = { [path]: 'original' }
    const { agent, host, id, workspace } = writableSetup(files)
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ [path]: 'agent' }))
    await agent.submit(id, 'Change the gem')
    await flushPromises()
    const read = Promise.withResolvers<string | null>()
    vi.mocked(workspace.readText).mockImplementationOnce(() => read.promise)
    vi.mocked(host.worktreeChanged).mockClear()
    const keeping = agent.acceptChanges(agent.changesetFor(id)!.id)
    host.projectKey = 'second'
    read.resolve('original')
    await keeping
    expect(host.worktreeChanged).not.toHaveBeenCalled()
    expect(agent.snapshot().threads).toEqual([])
    expect(agent.snapshot().reviewing).toEqual([])
  })

  it('cancels pending verification as soon as rejection starts', async () => {
    const path = 'BP/items/gem.json'
    const files = { [path]: 'original' }
    const { agent, id, lint } = writableSetup(files)
    const report = Promise.withResolvers<never[]>()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (request, emit) => {
      await writes({ [path]: 'broken' })(request, emit)
      await flushPromises()
      lint.mockImplementation(async found => {
        await report.promise
        return found.get(path) === 'broken'
          ? [{ path, line: 1, severity: 'error', message: 'Broken agent edit' }]
          : []
      })
    })
    const turn = agent.submit(id, 'Change the gem')
    await vi.waitFor(() => expect(agent.changesetFor(id)?.verification.state).toBe('running'))
    const rejecting = agent.rejectChanges(agent.changesetFor(id)!.id)
    report.resolve([])
    await Promise.all([rejecting, turn])
    expect(streamAgentTurn).toHaveBeenCalledOnce()
    expect(files[path]).toBe('original')
    expect(agent.changesetFor(id)).toBeNull()
  })

  it('verifies changed files and starts one silent fix-up turn for errors', async () => {
    const files: Record<string, string> = {}
    const { agent, id, lint } = writableSetup(files)
    lint.mockImplementation(found =>
      !found.has('BP/items/gem.json') || found.get('BP/items/gem.json') === 'fixed'
        ? []
        : [
            {
              path: 'BP/items/gem.json',
              line: 1,
              severity: 'error' as const,
              message: 'Missing format_version'
            }
          ]
    )
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(writes({ 'BP/items/gem.json': 'broken' }, () => 'a'))
      .mockImplementationOnce(async (request, emit) => {
        expect(request.prompt).toContain('Missing format_version')
        await writes({ 'BP/items/gem.json': 'fixed' }, () => 'b')(request, emit)
      })
    await agent.submit(id, 'Add a gem')
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(agent.changesetFor(id)?.verification.state).toBe('clean'))
    const thread = agent.snapshot().threads.find(entry => entry.id === id)!
    expect(thread.messages.filter(message => message.role === 'user')).toHaveLength(1)
    expect(
      thread.messages.some(message => message.role === 'status' && message.text.includes('Fixing'))
    ).toBe(true)
    // Both turns land in one changeset whose "before" is the state before the first turn.
    expect(agent.changesetFor(id)!.entries).toHaveLength(1)
    expect(agent.changesetFor(id)!.entries[0]!.before).toEqual({ kind: 'missing' })
  })

  it('reports remaining errors instead of looping once the fix-up limit is reached', async () => {
    const { agent, id, lint } = writableSetup({})
    lint.mockImplementation(found =>
      found.has('BP/items/gem.json')
        ? [{ path: 'BP/items/gem.json', line: 1, severity: 'error', message: 'Still broken' }]
        : []
    )
    vi.mocked(streamAgentTurn).mockImplementation(
      writes({ 'BP/items/gem.json': 'broken' }, () => crypto.randomUUID())
    )
    await agent.submit(id, 'Add a gem')
    await vi.waitFor(() => expect(agent.changesetFor(id)?.verification.state).toBe('issues'))
    await flushPromises()
    expect(streamAgentTurn).toHaveBeenCalledTimes(2)
  })

  it('retains pre-existing errors without starting an unrelated automatic repair', async () => {
    const path = 'BP/items/gem.json'
    const files = { [path]: 'old source' }
    const { agent, id, lint } = writableSetup(files)
    lint.mockImplementation(found => [
      {
        path,
        line: found.get(path) === 'old source' ? 1 : 10,
        severity: 'error' as const,
        message: 'Existing unsupported component'
      }
    ])
    vi.mocked(streamAgentTurn).mockImplementationOnce(
      writes({ [path]: 'new source' }, () => 'write')
    )
    await agent.submit(id, 'Update an unrelated field')
    await vi.waitFor(() => expect(agent.changesetFor(id)?.verification.state).toBe('clean'))
    expect(streamAgentTurn).toHaveBeenCalledOnce()
  })

  it('checks untouched dependents after deletion and includes introduced reference errors in the repair', async () => {
    const removed = 'RP/animations/firefly.json',
      dependent = 'RP/entity/firefly.json'
    const files: Record<string, string> = {
      [removed]: '{}',
      [dependent]: '{"animation":"animation.firefly"}'
    }
    const { agent, id, lint } = writableSetup(files)
    lint.mockImplementation(found =>
      found.has(removed)
        ? []
        : [
            {
              path: dependent,
              line: 1,
              severity: 'error' as const,
              message: 'Referenced animation is missing'
            }
          ]
    )
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (_request, emit) => {
        await emit({
          type: 'toolRequest',
          requestId: 'delete',
          name: 'Delete',
          input: { path: removed }
        })
      })
      .mockImplementationOnce(async request => {
        expect(request.prompt).toContain(dependent)
        expect(request.prompt).toContain('files you did not touch included')
      })
    await agent.submit(id, 'Remove the animation')
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(agent.changesetFor(id)?.verification.state).toBe('issues'))
    expect(files[dependent]).toBe('{"animation":"animation.firefly"}')
  })

  it('switches provider mid-thread and hands the transcript to the new session', async () => {
    const { agent, id } = setup()
    agent.observeHostStatus({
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
    await agent.submit(id, 'Where do fireflies spawn?')
    await flushPromises()
    agent.setProvider(id, 'codex')
    const thread = agent.snapshot().threads.find(entry => entry.id === id)!
    expect(thread).toMatchObject({
      provider: 'codex',
      providerSessionId: null,
      sessionReady: false
    })
    await agent.submit(id, 'Make them rarer')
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

  it('queues a message typed while the agent works and sends it next', async () => {
    const { agent, id } = setup()
    const first = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(undefined)
    const running = agent.submit(id, 'Make a firefly')
    await flushPromises()
    await agent.submit(id, 'Make it blue')
    await agent.submit(id, 'Make it blue')
    expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual(['Make it blue'])
    first.resolve(undefined)
    await running
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    expect(vi.mocked(streamAgentTurn).mock.calls[1]?.[0].prompt).toContain('Make it blue')
    expect(agent.queuedEntriesOf(id)).toEqual([])
  })

  it('keeps each queued prompt’s file, selection and attachments from submission', async () => {
    const { agent, host, id } = setup()
    const first = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(undefined)
    const running = agent.submit(id, 'Start')
    await flushPromises()
    Object.assign(host, { activePath: 'BP/a.json' })
    host.editorSelection = () => 'selected A'
    agent.captureSelection()
    agent.setMentions(id, ['RP/a.png'])
    await agent.submit(id, 'Fix this')
    Object.assign(host, { activePath: 'BP/b.json' })
    host.editorSelection = () => 'selected B'
    agent.captureSelection()
    agent.setMentions(id, ['RP/b.png'])
    await agent.submit(id, 'Fix this')
    expect(agent.queuedEntriesOf(id).map(entry => entry.context.activePath)).toEqual([
      'BP/a.json',
      'BP/b.json'
    ])
    expect(agent.mentionsOf(id)).toEqual([])
    expect(agent.snapshot().selection).toBeNull()
    Object.assign(host, { activePath: 'BP/unrelated.json' })
    first.resolve(undefined)
    await running
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(3))
    const requests = vi
      .mocked(streamAgentTurn)
      .mock.calls.slice(1)
      .map(([request]) => request)
    expect(requests[0]?.context).toContain('looking at BP/a.json')
    expect(requests[0]?.context).toContain('RP/a.png')
    expect(requests[0]?.context).toContain('Selected in BP/a.json:\n```\nselected A')
    expect(requests[1]?.context).toContain('looking at BP/b.json')
    expect(requests[1]?.context).toContain('RP/b.png')
    expect(requests[1]?.context).not.toContain('RP/a.png')
    expect(requests.every(request => !request.context?.includes('unrelated'))).toBe(true)
  })

  it('restores pending review after a project switch and a controller restart', async () => {
    const stores = { threads: createMemoryThreadStore(), drafts: new Map() as DraftStore }
    const path = 'BP/items/gem.json'
    const files = { [path]: 'before' }
    const { agent, host, id } = writableSetup(files, stores)
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ [path]: 'after' }))
    await agent.submit(id, 'Edit the gem')
    await flushPromises()
    host.projectKey = 'second'
    await flushPromises()
    expect(agent.snapshot().changesets).toEqual([])
    host.projectKey = 'first'
    await flushPromises()
    expect(agent.changesetFor(id)?.entries[0]?.before).toEqual({ kind: 'text', text: 'before' })
    const reopened = writableSetup(files, stores).agent
    await flushPromises()
    await reopened.acceptChanges(reopened.changesetFor(id)!.id)
    expect(files[path]).toBe('after')
    expect(reopened.snapshot().changesets).toEqual([])
    // Nothing is left to review, so the draft is gone too.
    expect(stores.drafts.size).toBe(0)
  })

  it('shows a draft another tool made as a thread awaiting review', async () => {
    const drafts: DraftStore = new Map([
      [
        'first/add_gem',
        {
          title: 'Add a gem',
          changes: new Map([['BP/items/gem.json', { before: null, after: '{}' }]]),
          checkpoints: new Map()
        }
      ]
    ])
    const { agent } = writableSetup({}, { drafts })
    await flushPromises()
    const thread = agent.snapshot().threads.find(entry => entry.title === 'Add a gem')!
    expect(agent.changesetFor(thread.id)?.entries.map(entry => entry.path)).toEqual([
      'BP/items/gem.json'
    ])
    // A full check waits until somebody looks at the changes.
    expect(agent.changesetFor(thread.id)?.verification.state).toBe('idle')
    agent.showPane(thread.id)
    await flushPromises()
    expect(agent.changesetFor(thread.id)?.verification.state).toBe('clean')
  })

  it('tells the agent when an edit cannot be stored', async () => {
    const { agent, id, draftStore } = writableSetup({})
    draftStore.set = () => {
      throw new Error('Storage quota exceeded')
    }
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/a.json': 'after' }))
    await agent.submit(id, 'Edit the gem')
    await flushPromises()
    expect(submitAgentTool).toHaveBeenCalledWith(
      'BP/a.json',
      false,
      expect.stringContaining('Storage quota exceeded'),
      undefined,
      expect.objectContaining({ error: expect.objectContaining({ code: 'TOOL_FAILED' }) })
    )
    expect(agent.changesetFor(id)).toBeNull()
  })

  it('keeps pending review reachable when its thread is deleted', async () => {
    const { agent, id } = writableSetup({})
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/a.json': '{}' }, () => 'write'))
    await agent.submit(id, 'Add a file')
    await flushPromises()
    agent.deleteThread(id)
    expect(agent.snapshot().threads.some(thread => thread.id === id)).toBe(true)
    expect(agent.changesetFor(id)).not.toBeNull()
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
    const first = agent.submit(id, 'First request')
    const second = agent.submit(id, 'Second request')
    loaded.resolve([])
    await flushPromises()
    expect(streamAgentTurn).toHaveBeenCalledOnce()
    expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual(['Second request'])
    finish.resolve(undefined)
    await Promise.all([first, second])
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
  })

  it('keeps finished changes while the thread goes on working', async () => {
    const files: Record<string, string> = {}
    const { agent, id } = writableSetup(files)
    const more = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (request, emit) => {
      await writes({ 'BP/a.json': 'first' })(request, emit)
      await more.promise
      await writes({ 'BP/b.json': 'second' })(request, emit)
    })
    const turn = agent.submit(id, 'Edit')
    await vi.waitFor(() => expect(agent.changesetFor(id)?.entries).toHaveLength(1))
    await agent.acceptChanges(agent.changesetFor(id)!.id)
    expect(files).toEqual({ 'BP/a.json': 'first' })
    expect(agent.snapshot().runs[id]).toBeDefined()
    more.resolve(undefined)
    await turn
    await flushPromises()
    expect(agent.changesetFor(id)?.entries.map(entry => entry.path)).toEqual(['BP/b.json'])
    expect(files).toEqual({ 'BP/a.json': 'first' })
  })

  it('goes back to before a message with the files as they were', async () => {
    const path = 'BP/a.json'
    const { agent, id, host } = writableSetup({ [path]: 'v0' })
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(writes({ [path]: 'v1' }))
      .mockImplementationOnce(writes({ [path]: 'v2', 'BP/b.json': '{}' }))
    await agent.submit(id, 'First')
    await flushPromises()
    await agent.submit(id, 'Second')
    await flushPromises()
    const summaries = () =>
      agent
        .snapshot()
        .threads[0]!.messages.filter(message => message.role === 'files')
        .map(message => message.changes?.map(change => change.path))
    // Each turn lists only what it changed.
    expect(summaries()).toEqual([[path], [path, 'BP/b.json']])
    const second = agent.snapshot().threads[0]!.messages.find(message => message.text === 'Second')!
    await agent.rewind(id, second.id, true)
    expect(agent.changesetFor(id)?.entries.map(entry => [entry.path, entry.after])).toEqual([
      [path, 'v1']
    ])
    expect(agent.draftOf(id)).toBe('Second')
    expect(agent.mentionsOf(id)).toContain(host.activePath)
    expect(summaries()).toEqual([[path]])
  })

  it('checks the files again after going back', async () => {
    const path = 'BP/a.json'
    const { agent, id, lint } = writableSetup({})
    lint.mockImplementation(files =>
      files.get(path) === 'bad' ? [{ path, line: 1, severity: 'warning', message: 'Broken' }] : []
    )
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(writes({ [path]: 'bad' }))
      .mockImplementationOnce(writes({ [path]: 'good' }))
    await agent.submit(id, 'First')
    await agent.submit(id, 'Second')
    await vi.waitFor(() => expect(agent.changesetFor(id)?.verification.state).toBe('clean'))
    const second = agent.snapshot().threads[0]!.messages.find(message => message.text === 'Second')!
    await agent.rewind(id, second.id, true)
    await vi.waitFor(() => expect(agent.changesetFor(id)?.verification.state).toBe('issues'))
  })

  it('takes a queued message back with its files and selection', async () => {
    const { agent, id, host } = setup()
    const turn = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn).mockImplementation(() => turn.promise)
    const running = agent.submit(id, 'Working')
    await flushPromises()
    agent.setMentions(id, ['RP/reference.png'])
    host.editorSelection = () => 'selected'
    agent.captureSelection()
    await agent.submit(id, 'Match this')
    expect(agent.mentionsOf(id)).toEqual([])
    Object.assign(host, { activePath: 'BP/other.json' })
    agent.editQueued(id, 0)
    expect(agent.queuedEntriesOf(id)).toEqual([])
    expect(agent.draftOf(id)).toBe('Match this')
    expect(agent.mentionsOf(id)).toEqual(['BP/entity.json', 'RP/reference.png'])
    await agent.submit(id, 'Match this')
    expect(agent.queuedEntriesOf(id)[0]!.context.selection).toEqual({
      path: 'BP/entity.json',
      text: 'selected'
    })
    agent.stop()
    turn.resolve(undefined)
    await running
  })

  it('retries with the original context after the user navigates elsewhere', async () => {
    const { agent, id, host } = setup()
    agent.setMentions(id, ['RP/original.png'])
    vi.mocked(streamAgentTurn)
      .mockRejectedValueOnce(new Error('Connection lost'))
      .mockResolvedValue(undefined)
    await agent.submit(id, 'Fix this')
    const original = vi.mocked(streamAgentTurn).mock.calls[0]![0].context
    Object.assign(host, { activePath: 'BP/unrelated.json' })
    agent.retry(id)
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    expect(vi.mocked(streamAgentTurn).mock.calls[1]![0].context).toContain(
      'The user is looking at BP/entity.json.'
    )
    expect(vi.mocked(streamAgentTurn).mock.calls[1]![0].context).toContain(
      'Files the user attached: RP/original.png.'
    )
    expect(original).toContain('BP/entity.json')
  })

  it('adds stored threads to one started while they load', async () => {
    const stored = createMemoryThreadStore()
    const earlier = createAgentThread({
      id: 'earlier',
      provider: 'claude',
      model: 'sonnet',
      effort: 'medium'
    })
    await stored.write('first', [earlier], [])
    const gate = Promise.withResolvers<undefined>()
    const load = stored.load
    stored.load = async key => {
      await gate.promise
      return load(key)
    }
    const images = createMemoryToolImageStore()
    const image = { mimeType: 'image/png', data: 'AAAA' } as never
    await images.save('first', 'earlier', 'message', [image])
    const { agent, id } = setup(undefined, images, stored)
    await flushPromises()
    expect(agent.snapshot().threads.map(thread => thread.id)).toEqual([id])
    expect(images.records.size).toBe(1)
    gate.resolve(undefined)
    await vi.waitFor(() => expect(agent.snapshot().threads).toHaveLength(2))
    await flushPromises()
    expect(agent.snapshot().activeId).toBe(id)
    expect([...stored.projects.get('first')!.keys()].sort()).toEqual(['earlier', id].sort())
    expect(images.records.size).toBe(1)
  })

  it('keeps stored threads and images when they cannot be loaded, until a retry', async () => {
    const stored = createMemoryThreadStore()
    const earlier = {
      ...createAgentThread({
        id: 'earlier',
        provider: 'claude',
        model: 'sonnet',
        effort: 'medium'
      }),
      title: 'Add a boss'
    }
    await stored.write('first', [earlier], [])
    const load = stored.load
    stored.load = vi.fn(load).mockRejectedValueOnce(new Error('Database is locked'))
    const drafts: DraftStore = new Map([
      [
        'first/earlier',
        {
          title: '',
          changes: new Map([['BP/a.json', { before: null, after: '{}' }]]),
          checkpoints: new Map()
        }
      ]
    ])
    const images = createMemoryToolImageStore()
    await images.save('first', 'earlier', 'message', [
      { mimeType: 'image/png', data: 'AAAA' } as never
    ])
    const { agent, id } = setup(undefined, images, stored, drafts)
    await flushPromises()
    expect(agent.snapshot().reviewStorageError).toContain(
      'Agent threads could not be loaded: Database is locked'
    )
    expect(images.records.size).toBe(1)
    expect(stored.projects.get('first')!.get('earlier')!.title).toBe('Add a boss')
    await agent.retryStorage()
    await flushPromises()
    expect(agent.snapshot().reviewStorageError).toBeNull()
    expect(agent.snapshot().threads.map(thread => thread.title)).toContain('Add a boss')
    expect(agent.changesetFor('earlier')).not.toBeNull()
    expect(stored.projects.get('first')!.get('earlier')!.title).toBe('Add a boss')
    expect(stored.projects.get('first')!.has(id)).toBe(true)
  })

  it.each([false, true])(
    'protects a conflicted thread until reopen (queued save %s)',
    async queued => {
      const threads = createMemoryThreadStore()
      const load = threads.load
      threads.load = vi.fn(load).mockRejectedValueOnce(new Error('Database is locked'))
      const { agent, id, host } = setup(undefined, undefined, threads)
      await flushPromises()
      vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
      await agent.submit(id, 'Here in this window')
      await flushPromises()
      const local = agent.snapshot().threads.find(thread => thread.id === id)!.messages
      const other = setup(undefined, undefined, threads).agent
      await flushPromises()
      await other.submit(id, 'In the other window')
      await flushPromises()
      const stored = threads.projects.get('first')!.get(id)!
      expect(stored.messages.length).toBeGreaterThan(local.length)
      const gate = Promise.withResolvers<void>()
      threads.load = async key => {
        await gate.promise
        return load(key)
      }
      const retry = agent.retryStorage()
      if (queued) agent.setMode(id, 'ask')
      gate.resolve()
      await retry
      await flushPromises()
      expect(threads.projects.get('first')!.get(id)).toEqual(stored)
      expect(agent.snapshot().reviewStorageError).toMatch(/copy.*reopen.*other window/i)
      expect(agent.snapshot().threads.find(thread => thread.id === id)?.messages).toEqual(local)
      agent.setMode(id, 'full')
      agent.newThread()
      const next = agent.snapshot().activeId!
      await agent.retryStorage()
      await flushPromises()
      expect(threads.projects.get('first')!.has(next)).toBe(true)
      expect(threads.projects.get('first')!.get(id)).toEqual(stored)
      host.projectKey = 'second'
      host.projectKey = 'first'
      await flushPromises()
      expect(agent.snapshot().reviewStorageError).toBeNull()
      expect(agent.snapshot().threads.find(thread => thread.id === id)?.messages).toEqual(
        stored.messages
      )
      agent.setMode(id, 'ask')
      await flushPromises()
      expect(threads.projects.get('first')!.get(id)?.mode).toBe('ask')
    }
  )

  it('conflict during retry blocks queued prompts before guarded write completes', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
    const { agent, id, project } = setup(undefined, undefined, threads)
    await flushPromises()
    const finish = Promise.withResolvers<void>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(() => finish.promise)
      .mockResolvedValue(undefined)
    const turn = agent.submit(id, 'work')
    await flushPromises()
    await agent.submit(id, 'follow up')
    agent.snapshot().hostStatus!.providers[0]!.available = false
    finish.resolve()
    await turn
    await flushPromises()
    expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual(['follow up'])
    const saved = threads.projects.get('first')!.get(id)!
    const write = threads.write
    vi.spyOn(threads, 'write').mockRejectedValueOnce(new Error('disk full'))
    agent.setMode(id, 'full')
    await flushPromises()
    expect(agent.snapshot().threadStorageError).toContain('disk full')
    const gate = Promise.withResolvers<void>()
    vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
      await write('first', [{ ...saved, title: 'new elsewhere' }], [])
      threads.write = async (...args) => {
        await gate.promise
        return write(...args)
      }
      agent.snapshot().hostStatus!.providers[0]!.available = true
      return []
    })
    const retry = agent.retryStorage()
    await flushPromises()
    expect(streamAgentTurn).toHaveBeenCalledTimes(1)
    gate.resolve()
    await retry
    await flushPromises()
    expect(agent.snapshot().reviewStorageError).toMatch(/copy.*reopen/i)
    expect(streamAgentTurn).toHaveBeenCalledTimes(1)
    expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual(['follow up'])
  })

  it('conflict during draft listing prevents a scheduled reset from starting', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const { agent, id, project } = setup(undefined, undefined, threads)
      await flushPromises()
      vi.mocked(streamAgentTurn)
        .mockImplementationOnce(async (_request, emit) => {
          await emit({ type: 'error', message: 'Limit reached', limit: { resetsAt: 2_000_000 } })
        })
        .mockResolvedValue(undefined)
      await agent.submit(id, 'work')
      agent.resumeAtReset(id)
      await flushPromises()
      const saved = threads.projects.get('first')!.get(id)!
      const write = threads.write
      const gate = Promise.withResolvers<void>()
      vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
        await write('first', [{ ...saved, title: 'new elsewhere', resumeAt: undefined }], [])
        threads.write = async (...args) => {
          await gate.promise
          return write(...args)
        }
        return []
      })
      await agent.retryStorage()
      await flushPromises()
      await vi.advanceTimersByTimeAsync(1_300_000)
      gate.resolve()
      await flushPromises()
      expect(agent.snapshot().reviewStorageError).toMatch(/copy.*reopen/i)
      expect(streamAgentTurn).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['reject', 'rewind', 'accept'])(
    'shared draft survives stale %s after a known conflict',
    async action => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const drafts: DraftStore = new Map()
      const files = {}
      const { agent, id } = writableSetup(files, { threads, drafts })
      await flushPromises()
      vi.mocked(streamAgentTurn)
        .mockImplementationOnce(writes({ 'BP/a.json': 'first' }))
        .mockImplementationOnce(writes({ 'BP/a.json': 'second' }))
      await agent.submit(id, 'local')
      await flushPromises()
      const other = writableSetup(files, { threads, drafts }).agent
      await flushPromises()
      await other.submit(id, 'other')
      await flushPromises()
      await agent.retryStorage()
      expect(agent.snapshot().reviewStorageError).toMatch(/copy.*reopen/i)
      const draft = () => [...drafts.values()][0]?.changes.get('BP/a.json')?.after
      expect(draft()).toBe('second')
      expect(agent.changesetFor(id)?.entries[0]?.after).toBe('first')
      if (action === 'reject') await agent.rejectChanges(agent.changesetFor(id)!.id)
      if (action === 'accept') await agent.acceptChanges(agent.changesetFor(id)!.id)
      if (action === 'rewind')
        await agent.rewind(
          id,
          agent.snapshot().threads.find(t => t.id === id)!.messages[0]!.id,
          true
        )
      await flushPromises()
      expect(files).toEqual({})
      expect(draft()).toBe('second')
    }
  )

  it('protects the newer record on reopen after failed delete and failed close save', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
    const { agent, id, host } = setup(undefined, undefined, threads)
    await flushPromises()
    const other = setup(undefined, undefined, threads).agent
    await flushPromises()
    const write = threads.write
    threads.write = vi
      .fn(write)
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(new Error('disk full'))
    await agent.deleteThread(id)
    await flushPromises()
    expect(agent.snapshot().threadStorageError).toContain('disk full')
    host.projectKey = 'second'
    await flushPromises()
    expect(threads.write).toHaveBeenCalledTimes(2)
    vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
    await other.submit(id, 'In the other window')
    await flushPromises()
    expect(threads.projects.get('first')!.get(id)?.messages[0]?.text).toBe('In the other window')
    host.projectKey = 'first'
    await flushPromises()
    expect(threads.projects.get('first')!.get(id)?.messages[0]?.text).toBe('In the other window')
  })

  it('stops work already running on a conflicted thread', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
    const { agent, id } = setup(undefined, undefined, threads)
    const finish = Promise.withResolvers<void>()
    vi.mocked(streamAgentTurn).mockImplementationOnce(() => finish.promise)
    const turn = agent.submit(id, 'Inspect the project')
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledOnce())
    await flushPromises()
    const signal = vi.mocked(streamAgentTurn).mock.calls[0]![2]
    const current = threads.projects.get('first')!.get(id)!
    await threads.write('first', [{ ...current, title: 'Edited elsewhere' }], [])
    await agent.retryStorage()
    finish.resolve()
    await turn
    await flushPromises()
    expect(signal.aborted).toBe(true)
    expect(threads.projects.get('first')!.get(id)?.title).toBe('Edited elsewhere')
  })

  it.each(['unchanged', 'failed read', 'listing drafts', 'deletion'])(
    'keeps newer messages on storage retry (%s)',
    async phase => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
      const { agent, id, project } = setup(undefined, undefined, threads)
      await flushPromises()
      const other = setup(undefined, undefined, threads).agent
      await flushPromises()
      vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
      if (phase !== 'unchanged') {
        vi.spyOn(threads, 'write').mockRejectedValueOnce(new Error('Disk full'))
        if (phase === 'deletion') await agent.deleteThread(id)
        else agent.setMode(id, 'full')
        await flushPromises()
        expect(agent.snapshot().threadStorageError).toContain('Disk full')
      }
      const addMessage = async () => {
        await other.submit(id, 'In the other window')
        await flushPromises()
        return []
      }
      if (phase === 'listing drafts' || phase === 'unchanged')
        vi.spyOn(project.drafts, 'list').mockImplementationOnce(addMessage)
      else await addMessage()
      if (phase === 'failed read')
        vi.mocked(threads.load).mockRejectedValueOnce(new Error('Read failed'))
      await agent.retryStorage()
      await flushPromises()
      const messages = other.snapshot().threads.find(thread => thread.id === id)!.messages
      expect(messages.length).toBeGreaterThan(0)
      expect(threads.projects.get('first')!.get(id)?.messages).toEqual(messages)
    }
  )

  it('keeps the copy warning through a later failed retry read', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
    const { agent, id } = setup(undefined, undefined, threads)
    await flushPromises()
    const current = threads.projects.get('first')!.get(id)!
    await threads.write('first', [{ ...current, title: 'Edited elsewhere' }], [])
    await agent.retryStorage()
    expect(agent.snapshot().reviewStorageError).toMatch(/copy.*reopen/i)
    vi.mocked(threads.load).mockRejectedValueOnce(new Error('Read failed'))
    await agent.retryStorage()
    expect(agent.snapshot().reviewStorageError).toMatch(/copy.*reopen/i)
  })

  it.each(['conflict', 'draft error'])(
    'retries independent failed writes after a %s',
    async problem => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
      const { agent, id, project } = setup(undefined, undefined, threads)
      await flushPromises()
      if (problem === 'conflict') {
        const current = threads.projects.get('first')!.get(id)!
        await threads.write('first', [{ ...current, title: 'Edited elsewhere' }], [])
      } else vi.spyOn(project.drafts, 'list').mockRejectedValue(new Error('Drafts unavailable'))
      await agent.retryStorage()
      vi.spyOn(threads, 'write').mockRejectedValueOnce(new Error('Disk full'))
      agent.newThread()
      const next = agent.snapshot().activeId!
      await flushPromises()
      expect(agent.snapshot().threadStorageError).toContain('Disk full')
      await agent.retryStorage()
      await flushPromises()
      expect(agent.snapshot().reviewStorageError).toContain(
        problem === 'conflict' ? 'Changed elsewhere' : 'Drafts unavailable'
      )
      expect(threads.projects.get('first')!.has(next)).toBe(true)
      expect(agent.snapshot().threadStorageError).toBeNull()
    }
  )

  it('saves edits queued while retrying an unchanged local thread', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
    const { agent, id } = setup(undefined, undefined, threads)
    await flushPromises()
    const retry = agent.retryStorage()
    agent.setMode(id, 'full')
    await retry
    await flushPromises()
    expect(agent.snapshot().reviewStorageError).toBeNull()
    expect(threads.projects.get('first')!.get(id)?.mode).toBe('full')
  })

  it('does not automatically resume a conflicted thread at reset', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
      const { agent, id } = setup(undefined, undefined, threads)
      await flushPromises()
      vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
        await emit({ type: 'error', message: 'Limit reached', limit: { resetsAt: 2_000_000 } })
      })
      await agent.submit(id, 'Continue my work')
      agent.resumeAtReset(id)
      await flushPromises()
      const current = threads.projects.get('first')!.get(id)!
      await threads.write('first', [{ ...current, title: 'Edited elsewhere' }], [])
      await agent.retryStorage()
      await vi.advanceTimersByTimeAsync(1_300_000)
      expect(streamAgentTurn).toHaveBeenCalledTimes(1)
      expect(threads.projects.get('first')!.get(id)?.title).toBe('Edited elsewhere')
    } finally {
      vi.useRealTimers()
    }
  })

  describe('storage recovery with another window', () => {
    it.each(['failed list', 'failed read', 'draft listing', 'failed verification'])(
      'keeps an active turn from overwriting a newer draft (%s)',
      async mode => {
        const threads = createMemoryThreadStore()
        threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
        const drafts: DraftStore = new Map()
        const files = {}
        const { agent, id, project } = writableSetup(files, { threads, drafts })
        const finish = Promise.withResolvers<void>()
        vi.mocked(streamAgentTurn)
          .mockImplementationOnce(async (request, emit) => {
            await finish.promise
            await writes({ 'BP/a.json': 'stale' })(request, emit)
          })
          .mockImplementationOnce(writes({ 'BP/a.json': 'newer' }))
        const turn = agent.submit(id, 'local')
        await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledOnce())
        const other = writableSetup(files, { threads, drafts }).agent
        await flushPromises()
        const change = async () => {
          await other.submit(id, 'other')
          await flushPromises()
        }
        if (mode === 'failed read' || mode === 'failed list') {
          await change()
          if (mode === 'failed read')
            vi.mocked(threads.load).mockRejectedValueOnce(new Error('still locked'))
          else vi.spyOn(project.drafts, 'list').mockRejectedValueOnce(new Error('listing failed'))
        } else {
          const list = project.drafts.list
          vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
            await change()
            if (mode === 'draft listing') {
              finish.resolve()
              await flushPromises()
            } else vi.mocked(threads.load).mockRejectedValueOnce(new Error('still locked'))
            return list()
          })
        }
        await agent.retryStorage()
        finish.resolve()
        await turn
        await flushPromises()
        expect([...drafts.values()][0]?.changes.get('BP/a.json')?.after).toBe('newer')
      }
    )

    it('runs queued prompts and keeps changes in a new thread after a conflict', async () => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const files = {}
      const { agent, id } = writableSetup(files, { threads })
      await flushPromises()
      const saved = threads.projects.get('first')!.get(id)!
      await threads.write('first', [{ ...saved, title: 'other window' }], [])
      await agent.retryStorage()
      expect(agent.snapshot().reviewStorageError).toMatch(/copy.*reopen/i)
      agent.newThread()
      const clean = agent.snapshot().activeId!
      const finish = Promise.withResolvers<void>()
      vi.mocked(streamAgentTurn)
        .mockImplementationOnce(() => finish.promise)
        .mockImplementationOnce(writes({ 'BP/new.json': 'new' }))
      const turn = agent.submit(clean, 'unrelated work')
      await flushPromises()
      await agent.submit(clean, 'follow up')
      finish.resolve()
      await turn
      await flushPromises()
      await agent.retryStorage()
      expect(agent.queuedEntriesOf(clean)).toEqual([])
      await agent.acceptChanges(agent.changesetFor(clean)!.id)
      expect(files).toEqual({ 'BP/new.json': 'new' })
    })

    it.each(['pending guard', 'draft listing', 'failed read', 'refresh', 'second retry'])(
      'protects the shared draft during %s',
      async mode => {
        const threads = createMemoryThreadStore()
        threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
        const drafts: DraftStore = new Map()
        const files = {}
        const { agent, id, host, project } = writableSetup(files, { threads, drafts })
        const open = vi.spyOn(project.drafts, 'open')
        await flushPromises()
        vi.mocked(streamAgentTurn)
          .mockImplementationOnce(writes({ 'BP/a.json': 'first' }))
          .mockImplementationOnce(writes({ 'BP/a.json': 'second' }))
        await agent.submit(id, 'local')
        await flushPromises()
        const other = writableSetup(files, { threads, drafts }).agent
        await flushPromises()
        const gate = Promise.withResolvers<boolean>()
        let accept
        const changeset = agent.changesetFor(id)!.id
        if (mode === 'pending guard') {
          Object.assign(host, { openEditors: [{ path: 'BP/a.json', dirty: true }] })
          vi.mocked(host.withFileGuard).mockImplementationOnce(() => gate.promise)
          accept = agent.acceptChanges(changeset)
          await flushPromises()
          expect(host.withFileGuard).toHaveBeenCalledOnce()
        }
        const change = async () => {
          await other.submit(id, 'other')
          await flushPromises()
        }
        if (mode === 'refresh' || mode === 'second retry') {
          const draft = open.mock.results[0]!.value
          const changes = draft.changes
          vi.spyOn(draft, 'changes').mockImplementationOnce(async () => {
            if (mode === 'second retry') throw new Error('busy')
            await change()
            return changes()
          })
          if (mode === 'second retry') {
            await agent.retryStorage()
            expect(agent.snapshot().reviewStorageError).toContain('busy')
            await change()
          }
        } else if (mode === 'draft listing') {
          const list = project.drafts.list
          vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
            await change()
            return list()
          })
        } else await change()
        if (mode === 'failed read')
          vi.mocked(threads.load).mockRejectedValueOnce(new Error('still locked'))
        await agent.retryStorage()
        const draft = () => [...drafts.values()][0]?.changes.get('BP/a.json')?.after
        expect(draft()).toBe('second')
        if (mode === 'pending guard') {
          expect(agent.snapshot().reviewStorageError).toMatch(/copy.*reopen/i)
          gate.resolve(true)
          await accept
        } else {
          await agent.rewind(
            id,
            agent.snapshot().threads.find(t => t.id === id)!.messages[0]!.id,
            true
          )
        }
        await flushPromises()
        expect(files).toEqual({})
        expect(draft()).toBe('second')
      }
    )

    it('does not send queued follow-up when guarded recovery write fails again', async () => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const { agent, id, project } = setup(undefined, undefined, threads)
      await flushPromises()
      const finish = Promise.withResolvers<void>()
      vi.mocked(streamAgentTurn)
        .mockImplementationOnce(() => finish.promise)
        .mockResolvedValue(undefined)
      const turn = agent.submit(id, 'work')
      await flushPromises()
      await agent.submit(id, 'follow up')
      agent.snapshot().hostStatus!.providers[0]!.available = false
      finish.resolve()
      await turn
      await flushPromises()
      expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual(['follow up'])
      const other = setup(undefined, undefined, threads).agent
      await flushPromises()
      vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
        await other.submit(id, 'other')
        await flushPromises()
        vi.spyOn(threads, 'write').mockRejectedValueOnce(new Error('disk full'))
        agent.snapshot().hostStatus!.providers[0]!.available = true
        return []
      })
      await agent.retryStorage()
      await flushPromises()
      expect(streamAgentTurn).toHaveBeenCalledTimes(2)
      expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual(['follow up'])
    })

    it('does not start a turn in a thread another window deleted', async () => {
      const threads = createMemoryThreadStore()
      const { agent, id } = setup(undefined, undefined, threads)
      await flushPromises()
      await threads.write('first', [], [id])
      await agent.submit(id, 'Continue')
      expect(streamAgentTurn).not.toHaveBeenCalled()
      expect(threads.projects.get('first')!.has(id)).toBe(false)
      expect(agent.snapshot().reviewStorageError).toMatch(/copy.*reopen/i)
    })

    it('does not undo a deletion over a restored thread after retry', async () => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const { agent, id } = setup(undefined, undefined, threads)
      await flushPromises()
      vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
      agent.sideChat(id, { question: 'Side question' })
      const side = agent.snapshot().activeId!
      await flushPromises()
      const other = setup(undefined, undefined, threads).agent
      await flushPromises()
      const original = threads.projects.get('first')!.get(id)!
      await agent.deleteThread(id)
      await flushPromises()
      vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
      await threads.write('first', [original], [])
      await other.submit(id, 'other window')
      await flushPromises()
      await agent.retryStorage()
      agent.undo()
      await flushPromises()
      expect(agent.snapshot().threads.filter(thread => thread.id === id)).toHaveLength(1)
      expect(threads.projects.get('first')!.get(id)?.messages[0]?.text).toBe('other window')
      expect(threads.projects.get('first')!.get(side)?.messages[0]?.text).toBe('Side question')
    })

    it('does not save a second owner for a draft created during listing', async () => {
      const threads = createMemoryThreadStore()
      threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
      const drafts: DraftStore = new Map()
      const files = {}
      const { agent, project } = writableSetup(files, { threads, drafts })
      await flushPromises()
      const other = writableSetup(files, { threads, drafts }).agent
      await flushPromises()
      const list = project.drafts.list
      vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
        other.newThread()
        vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/new.json': 'newer' }))
        await other.submit(other.snapshot().activeId!, 'distinct message')
        await flushPromises()
        return list()
      })
      await agent.retryStorage()
      await flushPromises()
      const id = other.snapshot().activeId!
      const stored = threads.projects.get('first')!
      expect(stored.get(id)?.messages[0]?.text).toBe('distinct message')
      expect(stored.has(id.replaceAll('-', ''))).toBe(false)
    })

    it.each([false, true])(
      'protects transcript on retry with simultaneous undo of deletion (write failure %s)',
      async fail => {
        const threads = createMemoryThreadStore()
        const load = threads.load
        threads.load = vi.fn(load).mockRejectedValueOnce(new Error('locked'))
        const { agent, id } = setup(undefined, undefined, threads)
        await flushPromises()
        const other = setup(undefined, undefined, threads).agent
        await flushPromises()
        if (fail) vi.spyOn(threads, 'write').mockRejectedValueOnce(new Error('disk full'))
        const original = threads.projects.get('first')!.get(id)!
        await agent.deleteThread(id)
        await flushPromises()
        if (fail) expect(agent.snapshot().threadStorageError).toContain('disk full')
        vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
        if (!fail) await threads.write('first', [original], [])
        await other.submit(id, 'other window')
        await flushPromises()
        const saved = threads.projects.get('first')!.get(id)!
        expect(saved.messages[0]?.text).toBe('other window')
        const gate = Promise.withResolvers<void>()
        threads.load = async key => {
          await gate.promise
          return load(key)
        }
        const retry = agent.retryStorage()
        await flushPromises()
        expect(agent.snapshot().reviewLoading).toBe(true)
        agent.undo()
        gate.resolve()
        await retry
        await flushPromises()
        expect(threads.projects.get('first')!.get(id)?.messages).toEqual(saved.messages)
        expect(agent.snapshot().reviewStorageError).toMatch(/copy.*reopen/i)
      }
    )
  })

  it('checks drafts written by a second window even when the first failed to load threads', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('Database is locked'))
    const drafts: DraftStore = new Map()
    const { agent, id } = writableSetup({}, { threads, drafts })
    await vi.waitFor(() => expect(threads.projects.get('first')?.has(id)).toBe(true))
    const other = writableSetup({}, { threads, drafts }).agent
    await flushPromises()
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/a.json': 'new' }))
    await other.submit(id, 'Add a file')
    await flushPromises()
    expect(other.changesetFor(id)?.entries).toHaveLength(1)
    await vi.waitFor(() =>
      expect(threads.projects.get('first')!.get(id)?.messages.length).toBeGreaterThan(0)
    )
    const messages = threads.projects.get('first')!.get(id)!.messages
    await agent.deleteThread(id)
    await agent.deleteThread(id)
    agent.newThread()
    await vi.waitFor(() =>
      expect(threads.projects.get('first')?.has(agent.snapshot().activeId!)).toBe(true)
    )
    expect(threads.projects.get('first')!.get(id)?.messages).toEqual(messages)
    await flushPromises()
    expect(agent.snapshot().threads.map(thread => thread.id)).toContain(id)
    expect(agent.changesetFor(id)).toBeNull()
    expect(useToast().snapshot().at(-1)?.description).toContain('Reopen the project')
    expect([...drafts.values()][0]?.changes.get('BP/a.json')?.after).toBe('new')
  })

  it('keeps a job when another window has added a take since the last listing', async () => {
    const threads = createMemoryThreadStore()
    const drafts: DraftStore = new Map()
    const job = createAgentThread({
      id: 'job',
      provider: 'claude',
      model: 'sonnet',
      effort: 'medium'
    })
    await threads.write('first', [job], [])
    const { agent } = writableSetup({}, { threads, drafts })
    await flushPromises()
    const take = {
      ...job,
      id: 'take-a',
      title: 'Ghost A',
      archivedAt: Date.now(),
      take: 'A',
      parentId: job.id,
      draftOver: job.id
    }
    await threads.write('first', [take], [])
    drafts.set('first/takea', {
      title: take.title,
      over: job.id,
      changes: new Map([['RP/ghost.json', { before: null, after: '{}' }]]),
      checkpoints: new Map()
    })
    await agent.deleteThread(job.id)
    await flushPromises()
    expect(agent.snapshot().threads.map(thread => thread.id)).toContain(job.id)
    expect(threads.projects.get('first')?.has(job.id)).toBe(true)
    expect(useToast().snapshot().at(-1)?.description).toContain('Ghost A')
    expect(drafts.get('first/takea')?.changes.get('RP/ghost.json')?.after).toBe('{}')
  })

  it('does not bring back a thread deleted before the stored ones loaded', async () => {
    const stored = createMemoryThreadStore()
    stored.load = vi.fn(stored.load).mockRejectedValueOnce(new Error('Database is locked'))
    const { agent, id } = setup(undefined, undefined, stored)
    await vi.waitFor(() => expect(stored.projects.get('first')?.has(id)).toBe(true))
    await agent.deleteThread(id)
    await agent.retryStorage()
    expect(agent.snapshot().threads).toEqual([])
    await vi.waitFor(() => expect(stored.projects.get('first')!.size).toBe(0))
  })

  it('keeps the stored Desk conversation as a thread when another was begun', async () => {
    const stored = createMemoryThreadStore()
    const desk = {
      ...createAgentThread({
        id: 'desk',
        provider: 'claude',
        model: 'sonnet',
        effort: 'medium'
      }),
      desk: true,
      messages: [{ id: 'm', role: 'user' as const, text: 'Earlier', createdAt: 1 }]
    }
    await stored.write('first', [desk], [])
    stored.load = vi.fn(stored.load).mockRejectedValueOnce(new Error('Database is locked'))
    const { agent } = setup(undefined, undefined, stored)
    await flushPromises()
    await agent.summon('Hello')
    const begun = agent.snapshot().deskId
    await agent.retryStorage()
    await flushPromises()
    const { deskId, threads } = agent.snapshot()
    expect(deskId).toBe(begun)
    expect(threads.filter(thread => thread.desk)).toHaveLength(1)
    expect(threads.find(thread => thread.id === 'desk')?.messages[0]?.text).toBe('Earlier')
    expect(stored.projects.get('first')!.get('desk')?.messages).toHaveLength(1)
  })

  it('says when threads cannot be saved and clears it after a retry', async () => {
    const stored = createMemoryThreadStore()
    const write = stored.write
    stored.write = vi.fn(async () => {
      throw new Error('Disk full')
    })
    const { agent, id } = setup(undefined, undefined, stored)
    await vi.waitFor(() => expect(agent.snapshot().threadStorageError).toContain('Disk full'))
    stored.write = write
    await agent.retryStorage()
    await vi.waitFor(() => expect(agent.snapshot().threadStorageError).toBeNull())
    expect(stored.projects.get('first')!.has(id)).toBe(true)
  })

  it('keeps the draft and attachments when retrying to load threads', async () => {
    const store = createMemoryThreadStore()
    store.load = vi.fn(store.load).mockRejectedValueOnce(new Error('Temporarily unavailable'))
    const { agent, id } = setup(undefined, undefined, store)
    await flushPromises()
    agent.setDraft(id, 'My next request')
    agent.setMentions(id, ['BP/a.json'])
    await agent.retryStorage()
    expect(agent.snapshot().reviewStorageError).toBeNull()
    expect(agent.draftOf(id)).toBe('My next request')
    expect(agent.mentionsOf(id)).toEqual(['BP/a.json'])
    expect(agent.snapshot().activeId).toBe(id)
  })

  it('keeps queued context through a provider disconnect', async () => {
    const { agent, id } = setup()
    const finish = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(() => finish.promise)
      .mockResolvedValue(undefined)
    const turn = agent.submit(id, 'Start')
    await flushPromises()
    agent.setMentions(id, ['BP/a.json'])
    await agent.submit(id, 'Follow-up')
    agent.snapshot().hostStatus!.providers[0]!.available = false
    finish.resolve(undefined)
    await turn
    await flushPromises()
    expect(agent.queuedEntriesOf(id).map(entry => entry.text)).toEqual(['Follow-up'])
    vi.mocked(fetchAgentStatus).mockResolvedValue({
      providers: [{ id: 'claude', label: 'Claude Code', available: true, detail: null }]
    })
    await agent.refreshStatus()
    await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledTimes(2))
    expect(vi.mocked(streamAgentTurn).mock.calls[1]![0].context).toContain('BP/a.json')
  })

  it('runs threads side by side, each in its own draft', async () => {
    const path = 'BP/items/gem.json'
    const files = { [path]: 'project' }
    const { agent, id } = writableSetup(files)
    agent.newThread()
    const second = agent.snapshot().activeId!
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
    const turns = [agent.submit(id, 'Make a gem'), agent.submit(second, 'Make another')]
    await vi.waitFor(() => expect(agent.snapshot().changesets).toHaveLength(2))
    expect(agent.changesetFor(id)?.entries[0]?.after).toBe('first')
    expect(agent.changesetFor(second)?.entries[0]?.after).toBe('second')
    expect(files[path]).toBe('project')
    expect(agent.snapshot().statuses).toMatchObject({
      [id]: { kind: 'working' },
      [second]: { kind: 'approval' }
    })
    agent.stop(second)
    expect(agent.snapshot().runs[id]).toBeDefined()
    finish.resolve(undefined)
    await Promise.all(turns)
    await flushPromises()
    expect(agent.snapshot().runs).toEqual({})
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
  await agent.submit(id, 'Inspect it')
  expect(workspace.capabilities).toHaveBeenCalledOnce()
  expect(vi.mocked(streamAgentTurn).mock.calls[0]?.[0].capabilities).toEqual(capabilities)
})

it('retires a pending capability snapshot before starting a provider after a project change', async () => {
  const { agent, id, workspace, host } = setup()
  const capture = Promise.withResolvers<ReturnType<typeof emptyProjectCapabilities>>()
  workspace.capabilities = () => capture.promise
  const sending = agent.submit(id, 'Inspect it')
  await flushPromises()
  host.projectKey = 'second'
  capture.resolve(emptyProjectCapabilities('unavailable'))
  await sending
  expect(streamAgentTurn).not.toHaveBeenCalled()
})

/** Streamed text shows with the next frame. */
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))

describe('agent session publication structural sharing and isolation', () => {
  it('reuses untouched threads, messages, changesets, mentions, and queues across publishes', async () => {
    const { agent, id: firstId } = setup()
    const rawMentions = ['BP/entities/fox.json']
    agent.setMentions(firstId, rawMentions)
    // Mutating the caller-owned array after setMentions must not leak into published state.
    rawMentions.push('BP/leaked.json')

    agent.newThread()
    const secondId = agent.snapshot().activeId!

    const turn = Promise.withResolvers<undefined>()
    let emit!: (event: AgentEvent) => unknown
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, next) => {
      emit = next
      await turn.promise
    })

    const running = agent.submit(secondId, 'Stream a reply')
    await flushPromises()
    await emit({ type: 'text', id: 'reply-1', text: 'Hello', mode: 'replace' })
    await nextFrame()

    const beforeChunk = agent.read()
    expect(beforeChunk.mentionMap[firstId]).toEqual(['BP/entities/fox.json'])
    const firstBefore = beforeChunk.threads.find(thread => thread.id === firstId)!
    const secondBefore = beforeChunk.threads.find(thread => thread.id === secondId)!
    const userMessageBefore = secondBefore.messages[0]!

    // Typing a draft leaves threads, changesets, mentionMap, and queued references unchanged.
    agent.setDraft(secondId, 'Follow-up draft')
    const afterDraft = agent.read()
    expect(afterDraft.threads).toBe(beforeChunk.threads)
    expect(afterDraft.changesets).toBe(beforeChunk.changesets)
    expect(afterDraft.mentionMap).toBe(beforeChunk.mentionMap)
    expect(afterDraft.queued).toBe(beforeChunk.queued)

    // Streaming another chunk into secondId clones only secondId's updated message,
    // keeping firstId's thread and secondId's earlier user message structurally shared.
    await emit({ type: 'text', id: 'reply-1', text: ' world', mode: 'append' })
    await nextFrame()
    const afterChunk = agent.read()
    expect(afterChunk.threads).not.toBe(beforeChunk.threads)
    expect(afterChunk.threads.find(thread => thread.id === firstId)).toBe(firstBefore)
    const secondAfter = afterChunk.threads.find(thread => thread.id === secondId)!
    expect(secondAfter).not.toBe(secondBefore)
    expect(secondAfter.messages[0]).toBe(userMessageBefore)
    expect(secondBefore.messages[1]!.text).toBe('Hello')
    expect(secondAfter.messages[1]!.text).toBe('Hello world')
    expect(afterChunk.activeThread).toBe(secondAfter)
    expect(afterChunk.changesets).toBe(beforeChunk.changesets)
    expect(afterChunk.mentionMap).toBe(beforeChunk.mentionMap)
    expect(afterChunk.queued).toBe(beforeChunk.queued)

    // Queueing a prompt on secondId isolates published snapshots and freezes entries.
    await agent.submit(secondId, 'Queued follow-up')
    const afterQueue = agent.read()
    expect(afterQueue.queued).not.toBe(afterChunk.queued)
    expect(afterQueue.queued[secondId]!.map(entry => entry.text)).toEqual(['Queued follow-up'])
    expect(afterChunk.queued[secondId]).toBeUndefined()
    expect(Object.isFrozen(afterQueue.threads)).toBe(true)
    expect(Object.isFrozen(secondAfter)).toBe(true)
    expect(Object.isFrozen(secondAfter.messages)).toBe(true)
    expect(Object.isFrozen(afterQueue.mentionMap[firstId])).toBe(true)
    expect(Object.isFrozen(afterQueue.queued[secondId])).toBe(true)

    turn.resolve(undefined)
    await running
  })

  it('shares untouched changesets and never changes published ones', async () => {
    const { agent, id: firstId } = writableSetup({ 'BP/a.json': 'v0', 'BP/b.json': 'v0' })
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/a.json': 'v1' }))
    await agent.submit(firstId, 'Edit a')
    await flushPromises()
    const first = agent.read().changesets.find(entry => entry.threadId === firstId)!
    expect(first.entries[0]!.after).toBe('v1')
    agent.newThread()
    const secondId = agent.snapshot().activeId!
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/b.json': 'v2' }))
    await agent.submit(secondId, 'Edit b')
    await flushPromises()
    const second = agent.read().changesets.find(entry => entry.threadId === secondId)!
    expect(agent.read().changesets.find(entry => entry.threadId === firstId)).toBe(first)
    await agent.acceptChanges(second.id)
    expect(second.entries).toHaveLength(1)
    expect(agent.read().changesets).toEqual([first])
  })
})

/** What the last call of the provider was asked. */
const lastTurn = () => vi.mocked(streamAgentTurn).mock.calls.at(-1)![0]

/** A turn with a provider session that answers and ends. */
const answers =
  (session: string, text: string) =>
  async (_request: unknown, emit: (event: AgentEvent) => unknown) => {
    await emit({ type: 'session', providerSessionId: session })
    await emit({ type: 'text', id: session, text, mode: 'replace' })
  }

describe('thread actions', () => {
  it('snoozes a thread until its time and takes the step back', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const { agent, id } = setup()
      agent.snooze(id, 1_060_000)
      expect(agent.snapshot().sections[id]).toBe('snoozed')
      expect(agent.snapshot().undoText).toContain('Snoozed until')
      agent.undo()
      expect(agent.snapshot().sections[id]).toBe('done')
      expect(agent.snapshot().undoText).toBeNull()
      agent.snooze(id, 1_060_000)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(agent.snapshot().statuses[id]).toMatchObject({ kind: 'woke' })
      expect(agent.snapshot().sections[id]).toBe('needsYou')
    } finally {
      vi.useRealTimers()
    }
  })

  it('continues by itself once the usage limit has reset', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const { agent, id } = setup()
      vi.mocked(streamAgentTurn).mockImplementationOnce(async (_request, emit) => {
        await emit({ type: 'error', message: 'Limit reached', limit: { resetsAt: 2_000_000 } })
      })
      await agent.submit(id, 'Add a firefly')
      expect(agent.snapshot().statuses[id]).toMatchObject({ kind: 'limited' })
      agent.resumeAtReset(id)
      expect(agent.snapshot().sections[id]).toBe('snoozed')
      vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
      await vi.advanceTimersByTimeAsync(900_000)
      expect(streamAgentTurn).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(400_000)
      expect(streamAgentTurn).toHaveBeenCalledTimes(2)
      expect(lastTurn().prompt).toBe('Continue where you left off.')
      // It went on by itself, so there is no snooze to report.
      expect(agent.snapshot().statuses[id]?.kind).not.toBe('woke')
    } finally {
      vi.useRealTimers()
    }
  })

  it('forks the conversation with its changes and leaves the source alone', async () => {
    const { agent, id } = writableSetup({})
    vi.mocked(streamAgentTurn).mockImplementationOnce(async (request, emit) => {
      await emit({ type: 'session', providerSessionId: 'session-1' })
      await writes({ 'BP/a.json': '{}' })(request, emit)
      await emit({ type: 'text', id: 'reply', text: 'Done', mode: 'replace' })
    })
    await agent.submit(id, 'Add a file')
    await vi.waitFor(() => expect(agent.snapshot().runs[id]).toBeUndefined())
    agent.forkThread(id)
    const fork = agent.snapshot().activeId!
    expect(fork).not.toBe(id)
    await vi.waitFor(() =>
      expect(agent.changesetFor(fork)?.entries.map(entry => entry.path)).toEqual(['BP/a.json'])
    )
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/b.json': '{}' }))
    await agent.submit(fork, 'And another')
    await flushPromises()
    expect(lastTurn()).toMatchObject({ resumeSessionId: 'session-1', fork: true })
    expect(agent.changesetFor(fork)?.entries).toHaveLength(2)
    expect(agent.changesetFor(id)?.entries).toHaveLength(1)
  })

  it('asks in a side chat that cannot change the project', async () => {
    const { agent, id } = writableSetup({})
    vi.mocked(streamAgentTurn).mockImplementationOnce(answers('session-1', 'Done'))
    await agent.submit(id, 'Add a file')
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'BP/a.json': '{}' }))
    agent.sideChat(id, { question: 'Why this way?' })
    const side = agent.snapshot().activeId!
    expect(side).not.toBe(id)
    await vi.waitFor(() => expect(submitAgentTool).toHaveBeenCalled())
    await flushPromises()
    expect(vi.mocked(submitAgentTool).mock.calls[0]!.slice(0, 2)).toEqual(['BP/a.json', false])
    expect(agent.snapshot().threads.find(thread => thread.id === side)).toMatchObject({
      parentId: id,
      side: true
    })
    expect(agent.changesetFor(id)).toBeNull()
    expect(agent.changesetFor(side)).toBeNull()
  })

  it('archives a thread with those below it and brings them back', async () => {
    const { agent, id } = setup()
    vi.mocked(streamAgentTurn).mockResolvedValue(undefined)
    await agent.submit(id, 'Hello')
    agent.sideChat(id)
    const archived = () => agent.snapshot().threads.filter(thread => thread.archivedAt).length
    agent.archiveThread(id)
    expect(archived()).toBe(2)
    agent.undo()
    expect(archived()).toBe(0)
  })

  it('starts other agents below the thread that asked, whose changes join its draft', async () => {
    const { agent, id } = writableSetup({})
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (_request, emit) => {
        await emit({
          type: 'toolRequest',
          requestId: 'start',
          name: 'StartAgent',
          input: { title: 'Textures', prompt: 'Paint the firefly' }
        })
        await emit({
          type: 'toolRequest',
          requestId: 'read',
          name: 'ReadAgents',
          input: { wait_seconds: 5 }
        })
      })
      .mockImplementationOnce(writes({ 'RP/firefly.json': '{}' }))
    await agent.submit(id, 'Split this up')
    await flushPromises()
    const child = agent.snapshot().threads.find(thread => thread.parentId === id)!
    expect(child).toMatchObject({ title: 'Textures' })
    // The user stays where they are.
    expect(agent.snapshot().activeId).toBe(id)
    await vi.waitFor(() => expect(agent.changesetFor(id)?.entries).toHaveLength(1))
    expect(agent.changesetFor(child.id)).toBeNull()
    const read = vi.mocked(submitAgentTool).mock.calls.find(([request]) => request === 'read')!
    expect(read[2]).toContain('Textures')
    expect(read[2]).toContain('RP/firefly.json')
  })

  it('checks a thread again when an agent it started adds files after its turn', async () => {
    const { agent, id, lint } = writableSetup({})
    lint.mockImplementation(files =>
      files.has('RP/bad.json')
        ? [{ path: 'RP/bad.json', line: 1, severity: 'error', message: 'Broken' }]
        : []
    )
    const painted = Promise.withResolvers<undefined>()
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (request, emit) => {
        await emit({
          type: 'toolRequest',
          requestId: 'start',
          name: 'StartAgent',
          input: { title: 'Textures', prompt: 'Paint the firefly' }
        })
        await writes({ 'BP/good.json': '{}' })(request, emit)
      })
      .mockImplementationOnce(async (request, emit) => {
        await painted.promise
        await writes({ 'RP/bad.json': '{}' })(request, emit)
      })
    await agent.submit(id, 'Split this up')
    await vi.waitFor(() => expect(agent.changesetFor(id)?.verification.state).toBe('clean'))
    painted.resolve(undefined)
    await vi.waitFor(() => expect(agent.changesetFor(id)?.verification.state).toBe('issues'))
    expect(streamAgentTurn).toHaveBeenCalledTimes(2)
  })

  it('answers a message to an idle agent before the turn it starts ends', async () => {
    const { agent, id } = writableSetup({})
    const childTurn = Promise.withResolvers<undefined>()
    let child = ''
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (_request, emit) => {
        await emit({
          type: 'toolRequest',
          requestId: 'start',
          name: 'StartAgent',
          input: { title: 'Textures', prompt: 'Paint the firefly' }
        })
      })
      .mockResolvedValueOnce(undefined)
    await agent.submit(id, 'Split this up')
    await flushPromises()
    child = agent.snapshot().threads.find(thread => thread.parentId === id)!.id
    vi.mocked(streamAgentTurn)
      .mockImplementationOnce(async (_request, emit) => {
        await emit({
          type: 'toolRequest',
          requestId: 'message',
          name: 'MessageAgent',
          input: { id: child, message: 'Make it glow' }
        })
      })
      .mockImplementationOnce(() => childTurn.promise)
    const asking = agent.submit(id, 'Ask for a glow')
    await vi.waitFor(() =>
      expect(vi.mocked(submitAgentTool).mock.calls.some(([request]) => request === 'message')).toBe(
        true
      )
    )
    expect(agent.snapshot().runs[child]).toBeDefined()
    childTurn.resolve(undefined)
    await asking
  })
})

describe('the Desk', () => {
  type Emit = (event: AgentEvent) => unknown
  const call = (emit: Emit, name: string, input: Record<string, unknown>) =>
    emit({ type: 'toolRequest', requestId: crypto.randomUUID(), name, input } as AgentEvent)
  /** Answers by prompt: the Desk's turns and those of its threads run side by side. */
  function script(turns: Record<string, (emit: Emit) => unknown>) {
    vi.mocked(streamAgentTurn).mockImplementation(async (request, emit) => {
      const key = Object.keys(turns).find(text => request.prompt.includes(text))
      if (key) await turns[key]!(emit)
    })
  }
  const turnOf = (text: string) =>
    vi.mocked(streamAgentTurn).mock.calls.find(([request]) => request.prompt.includes(text))?.[0]
  const write = (path: string, contents: string) => (emit: Emit) =>
    call(emit, 'Write', { path, contents })
  const paths = (agent: AgentController, id: string) =>
    agent.changesetFor(id)?.entries.map(entry => entry.path) ?? []
  const titled = (agent: AgentController, title: string) =>
    agent.snapshot().threads.find(thread => thread.title === title)!

  it('protects the destination of a take after a failed retry', async () => {
    const threads = createMemoryThreadStore()
    threads.load = vi.fn(threads.load).mockRejectedValueOnce(new Error('locked'))
    const drafts: DraftStore = new Map()
    const files = {}
    const { agent } = writableSetup(files, { threads, drafts })
    await flushPromises()
    script({
      'Two looks': emit =>
        call(emit, 'StartAgent', { title: 'Look', prompt: 'Draw it', job: 'Ghost', takes: 2 }),
      'take A of 2': write('RP/ghost.json', 'stale'),
      'take B of 2': write('RP/ghost.json', 'blue')
    })
    await agent.summon('Two looks')
    const take = titled(agent, 'Look A').id
    const job = titled(agent, 'Ghost').id
    await vi.waitFor(() => expect(paths(agent, take)).toHaveLength(1))
    await flushPromises()
    const other = writableSetup(files, { threads, drafts }).agent
    await flushPromises()
    vi.mocked(streamAgentTurn).mockImplementationOnce(writes({ 'RP/ghost.json': 'newer' }))
    await other.submit(job, 'change job')
    await flushPromises()
    const draft = () =>
      drafts.get('first/' + job.replaceAll('-', ''))?.changes.get('RP/ghost.json')?.after
    expect(draft()).toBe('newer')
    vi.mocked(threads.load).mockRejectedValueOnce(new Error('still locked'))
    await agent.retryStorage()
    await agent.acceptChanges(agent.changesetFor(take)!.id)
    await flushPromises()
    expect(draft()).toBe('newer')
  })

  it('is one conversation beside the threads and cannot edit', async () => {
    const { agent, id } = writableSetup({})
    script({ Hello: write('BP/a.json', '{}') })
    await agent.summon('Hello')
    await agent.summon('Hello again')
    const { deskId, activeId, threads } = agent.snapshot()
    expect(threads.filter(thread => thread.desk)).toHaveLength(1)
    expect(activeId).toBe(id)
    expect(turnOf('Hello')).toMatchObject({ desk: true, access: 'ask' })
    expect(vi.mocked(submitAgentTool).mock.calls[0]![1]).toBe(false)
    expect(agent.changesetFor(deskId!)).toBeNull()
    expect(agent.openNextWaiting()).toBeFalsy()
  })

  it('gives a selection its own thread and writes to a mentioned one directly', async () => {
    const { agent, host, id } = writableSetup({})
    script({})
    host.editorSelection = () => 'minecraft:health'
    agent.captureSelection()
    const asked = await agent.summon('What does this do?')
    expect(asked).not.toBe(agent.snapshot().deskId)
    expect(agent.snapshot().panelId).toBe(asked)
    expect(turnOf('What does this do?')?.desk).toBeUndefined()

    agent.setMentions(agent.snapshot().deskId!, [threadReference(id), 'BP/entity.json'])
    host.editorSelection = () => null
    agent.captureSelection()
    expect(await agent.summon('Make it faster')).toBe(id)
    expect(turnOf('Make it faster')).toMatchObject({
      context: expect.stringContaining('BP/entity')
    })
  })

  it('brings the parts of a job together in one draft and tells the Desk once', async () => {
    const files: Record<string, string> = {}
    const { agent } = writableSetup(files)
    script({
      'Add a firefly': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Firefly' })
        await call(emit, 'StartAgent', { title: 'Texture', prompt: 'Paint it', job: 'Firefly' })
      },
      'Build it': write('RP/firefly.geo.json', '{}'),
      'Paint it': write('RP/firefly.texture.json', '{}')
    })
    await agent.summon('Add a firefly')
    const job = titled(agent, 'Firefly')
    expect(job).toMatchObject({ job: true })
    await vi.waitFor(() => expect(paths(agent, job.id)).toHaveLength(2))
    expect(titled(agent, 'Model')).toMatchObject({ parentId: job.id, draftOver: job.id })
    expect(paths(agent, titled(agent, 'Model').id)).toEqual([])
    expect(files).toEqual({})
    await vi.waitFor(() => expect(turnOf('News from your threads')).toBeTruthy(), 4_000)
    const news = vi
      .mocked(streamAgentTurn)
      .mock.calls.filter(([request]) => request.prompt.includes('News from'))
    expect(news).toHaveLength(1)
    expect(news[0]![0].prompt).toContain('"Texture" is finished')
    await agent.acceptChanges(agent.changesetFor(job.id)!.id)
    expect(Object.keys(files)).toHaveLength(2)
  })

  it('starts a thread once what it waits for is done', async () => {
    const { agent } = writableSetup({})
    const modelled = Promise.withResolvers<undefined>()
    script({
      'Add a ghost': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Ghost' })
        await call(emit, 'StartAgent', {
          title: 'Animation',
          prompt: 'Move it',
          job: 'Ghost',
          after: [titled(agent, 'Model').id]
        })
      },
      'Build it': async emit => {
        await modelled.promise
        await write('RP/ghost.geo.json', '{}')(emit)
      },
      'Move it': emit => call(emit, 'Read', { path: 'RP/ghost.geo.json' })
    })
    await agent.summon('Add a ghost')
    await flushPromises()
    expect(turnOf('Move it')).toBeUndefined()
    modelled.resolve(undefined)
    await vi.waitFor(() => expect(turnOf('Move it')).toBeTruthy())
    await vi.waitFor(() =>
      expect(vi.mocked(submitAgentTool).mock.calls.at(-1)!.slice(1, 3)).toEqual([
        true,
        expect.stringContaining('{}')
      ])
    )
  })

  it('leaves work for later until its time or until the user starts it', async () => {
    const { agent } = writableSetup({})
    script({
      Tonight: async emit => {
        await call(emit, 'StartAgent', { title: 'Sounds', prompt: 'Add sounds', start: '02:30' })
        await call(emit, 'StartAgent', { title: 'Lang', prompt: 'Translate', start: 'reset' })
      }
    })
    await agent.summon('Tonight')
    const sounds = titled(agent, 'Sounds')
    expect(new Date(sounds.waits!.at!).getHours()).toBe(2)
    expect(sounds.waits!.at! - Date.now()).toBeLessThanOrEqual(25 * 3_600_000)
    expect(sounds.unattended).toBe(true)
    // No plan limit is known, so the Desk is told to name a time.
    expect(titled(agent, 'Lang')).toBeUndefined()
    expect(turnOf('Add sounds')).toBeUndefined()
    agent.wake(sounds.id)
    await vi.waitFor(() => expect(turnOf('Add sounds')).toBeTruthy())
  })

  it('carries work for later over a plan limit by itself', async () => {
    const { agent } = writableSetup({})
    const resetsAt = Date.now() + 3_600_000
    script({
      Tonight: emit =>
        call(emit, 'StartAgent', { title: 'Sounds', prompt: 'Add sounds', start: '02:30' }),
      'Add sounds': emit =>
        emit({ type: 'error', message: 'Limit reached', limit: { resetsAt } } as AgentEvent)
    })
    await agent.summon('Tonight')
    agent.wake(titled(agent, 'Sounds').id)
    await vi.waitFor(() =>
      expect(titled(agent, 'Sounds').resumeAt).toBeGreaterThanOrEqual(resetsAt)
    )
    // It goes on, so there is nothing to tell yet.
    expect(titled(agent, 'Sounds').reports).toEqual([agent.snapshot().deskId])
  })

  it('keeps the tested draft up to date and goes back to the project after it', async () => {
    const { agent, id, bridge } = writableSetup({ 'a.json': 'old', 'b.json': 'old' })
    const { drafts } = bridge
    const turn = async (files: Record<string, string>) => {
      vi.mocked(streamAgentTurn).mockImplementationOnce(writes(files))
      await agent.submit(id, 'Change it')
      await flushPromises()
    }
    await agent.testDraft(id)
    expect(drafts.test).not.toHaveBeenCalled()
    await turn({ 'a.json': 'new' })
    expect(drafts.changed).not.toHaveBeenCalled()
    await agent.testDraft(id)
    expect(drafts.test).toHaveBeenCalledWith(expect.objectContaining({ id }))
    // Another turn, and keeping one of two files, leave a draft to test.
    await turn({ 'a.json': 'newer', 'b.json': 'new' })
    expect(drafts.changed).toHaveBeenCalledTimes(1)
    const changeset = agent.changesetFor(id)!.id
    await agent.acceptChanges(changeset, ['a.json'])
    expect(drafts.changed).toHaveBeenCalledTimes(2)
    expect(drafts.stop).not.toHaveBeenCalled()
    await agent.acceptChanges(changeset)
    expect(drafts.stop).toHaveBeenCalledExactlyOnceWith(id, true)

    // Keeping one file first doesn't make the rejected rest a kept draft.
    await turn({ 'a.json': 'bad', 'b.json': 'bad' })
    await agent.testDraft(id)
    await agent.acceptChanges(agent.changesetFor(id)!.id, ['a.json'])
    await agent.rejectChanges(agent.changesetFor(id)!.id)
    expect(drafts.stop).toHaveBeenLastCalledWith(id, false)

    await turn({ 'a.json': 'worse' })
    drafts.test.mockRejectedValueOnce(new Error('No such profile'))
    await agent.testDraft(id)
    expect(agent.snapshot().activeThread!.messages.at(-1)).toMatchObject({
      role: 'error',
      text: 'No such profile'
    })
  })

  it('goes on testing in the job once a tested part is added to it', async () => {
    const { agent, bridge } = writableSetup({})
    script({
      'One part': emit =>
        call(emit, 'StartAgent', { title: 'Model', prompt: 'Shape it', job: 'Ghost' }),
      'Shape it': async emit => {
        await write('RP/ghost.geo.json', '"a"')(emit)
        await bridge.drafts.test({ id: titled(agent, 'Model').id })
      }
    })
    await agent.summon('One part')
    const job = titled(agent, 'Ghost').id
    await vi.waitFor(() => expect(paths(agent, job)).toHaveLength(1))
    await flushPromises()
    expect(bridge.drafts.move).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: job }))
    // Only the user starts a build that may open the server or the device page.
    expect(bridge.drafts.test).toHaveBeenCalledOnce()
    expect(bridge.drafts.stop).not.toHaveBeenCalled()
  })

  it.each(['take', 'job', 'loading', 'failed', 'stale take', 'stale job', 'read error'])(
    'blocks deletion of an archived take with changes (%s)',
    async scenario => {
      const threads = createMemoryThreadStore()
      const job = createAgentThread({
        id: 'job',
        provider: 'claude',
        model: 'sonnet',
        effort: 'medium'
      })
      const take = {
        ...job,
        id: 'take-a',
        title: 'Ghost A',
        archivedAt: Date.now(),
        take: 'A',
        parentId: job.id,
        draftOver: job.id
      }
      await threads.write('first', [job, take], [])
      const drafts: DraftStore = new Map([
        [
          'first/takea',
          {
            title: take.title,
            over: job.id,
            changes: new Map([['RP/ghost.json', { before: null, after: '{}' }]]),
            checkpoints: new Map()
          }
        ]
      ])
      const stored = drafts.get('first/takea')!
      const stale = scenario.startsWith('stale') || scenario === 'read error'
      if (stale) drafts.clear()
      const { agent, project } = writableSetup({}, { threads, drafts })
      const gate = Promise.withResolvers<void>()
      const list = project.drafts.list
      if (scenario === 'loading')
        vi.spyOn(project.drafts, 'list').mockImplementationOnce(async () => {
          await gate.promise
          return list()
        })
      if (scenario === 'failed')
        vi.spyOn(project.drafts, 'list').mockRejectedValueOnce(new Error('Storage unavailable'))
      await flushPromises()
      expect(titled(agent, take.title).id).toBe(take.id)
      if (stale) {
        expect(agent.changesetFor(take.id)).toBeNull()
        // Another window has written to the take since the initial listing.
        drafts.set('first/takea', stored)
      }
      if (scenario === 'read error') {
        const open = project.drafts.open
        vi.spyOn(project.drafts, 'open').mockImplementation((...args) => {
          const draft = open(...args)
          if (args[0] === take.id)
            vi.spyOn(draft, 'changes').mockRejectedValueOnce(new Error('Read failed'))
          return draft
        })
      }
      if (scenario === 'job') {
        agent.archiveThread(job.id)
        expect(
          agent.snapshot().threads.find(thread => thread.id === job.id)?.archivedAt
        ).toBeTruthy()
      }
      const target = scenario.endsWith('job') ? job.id : take.id
      await agent.deleteThread(target)
      if (scenario === 'read error') {
        expect(agent.snapshot().threads.map(thread => thread.id)).toContain(take.id)
        expect(useToast().snapshot().at(-1)?.description).toContain('Read failed')
        await agent.deleteThread(target)
      }
      gate.resolve()
      if (scenario === 'failed') await agent.retryStorage()
      await flushPromises()
      expect(agent.snapshot().threads.map(thread => thread.id)).toContain(take.id)
      expect(agent.snapshot().threads.map(thread => thread.id)).toContain(job.id)
      expect(drafts.get('first/takea')?.changes.get('RP/ghost.json')?.after).toBe('{}')
      if (stale) {
        // A stale transcript cannot safely record Use or Reject for another window's turn.
        expect(agent.changesetFor(take.id)).toBeNull()
        expect(useToast().snapshot().at(-1)?.description).toContain('Reopen the project')
        const reopened = writableSetup({}, { threads, drafts }).agent
        await flushPromises()
        expect(paths(reopened, take.id)).toEqual(['RP/ghost.json'])
        return
      }
      expect(paths(agent, take.id)).toEqual(['RP/ghost.json'])
      await agent.rejectChanges(agent.changesetFor(take.id)!.id)
      agent.deleteThread(take.id)
      await flushPromises()
      expect(titled(agent, take.title)).toBeUndefined()
      agent.undo()
      expect(titled(agent, take.title).id).toBe(take.id)
      expect(agent.changesetFor(take.id)).toBeNull()
    }
  )

  it('mixes takes in the job and lets the user change their mind', async () => {
    const { agent, draftStore } = writableSetup({})
    script({
      'Two looks': emit =>
        call(emit, 'StartAgent', { title: 'Look', prompt: 'Draw it', job: 'Ghost', takes: 2 }),
      'take A of 2': async emit => {
        await write('RP/ghost.geo.json', '"a"')(emit)
        await write('RP/ghost.texture.json', '"a"')(emit)
      },
      'take B of 2': async emit => {
        await write('RP/ghost.geo.json', '"b"')(emit)
        await write('RP/ghost.texture.json', '"b"')(emit)
      }
    })
    await agent.summon('Two looks')
    const [a, b, job] = ['Look A', 'Look B', 'Ghost'].map(title => titled(agent, title).id)
    await vi.waitFor(() => {
      expect(paths(agent, a!)).toHaveLength(2)
      expect(paths(agent, b!)).toHaveLength(2)
    })
    await flushPromises()
    expect(paths(agent, job!)).toEqual([])
    const mixed = () =>
      Object.fromEntries(
        [...draftStore.get(`first/${job!.replace(/-/g, '')}`)!.changes].map(([path, change]) => [
          path,
          change.after
        ])
      )
    await agent.useTake(a!)
    await agent.useTake(b!, ['RP/ghost.texture.json'])
    expect(mixed()).toEqual({ 'RP/ghost.geo.json': '"a"', 'RP/ghost.texture.json': '"b"' })
    expect(titled(agent, 'Look A').picked).toEqual(['RP/ghost.geo.json'])
    await agent.useTake(a!, ['RP/ghost.texture.json'])
    expect(mixed()).toEqual({ 'RP/ghost.geo.json': '"a"', 'RP/ghost.texture.json': '"a"' })
    agent.closeTakes(job!)
    expect(titled(agent, 'Look B').archivedAt).toBeTruthy()
    expect(paths(agent, job!)).toHaveLength(2)
  })

  it('finds jobs, takes and the Desk again after a restart', async () => {
    const stores = { threads: createMemoryThreadStore(), drafts: new Map() as DraftStore }
    const first = writableSetup({}, stores).agent
    script({
      'Two looks': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Ghost' })
        await call(emit, 'StartAgent', { title: 'Look', prompt: 'Draw', job: 'Ghost', takes: 2 })
      },
      'Build it': write('BP/ghost.json', '{}'),
      'take A of 2': write('RP/ghost.json', '"a"')
    })
    await first.summon('Two looks')
    await vi.waitFor(() => expect(paths(first, titled(first, 'Ghost').id)).toHaveLength(1))
    await vi.waitFor(() => expect(paths(first, titled(first, 'Look A').id)).toHaveLength(1))
    await flushPromises()
    const deskId = first.snapshot().deskId
    mounted.splice(0).forEach(wrapper => wrapper.unmount())

    const { agent } = writableSetup({}, stores)
    await vi.waitFor(() => expect(paths(agent, titled(agent, 'Look A').id)).toHaveLength(1))
    expect(agent.snapshot().deskId).toBe(deskId)
    expect(paths(agent, titled(agent, 'Ghost').id)).toEqual(['BP/ghost.json'])
    await agent.useTake(titled(agent, 'Look A').id)
    expect(paths(agent, titled(agent, 'Ghost').id)).toHaveLength(2)
  })

  it('keeps what an earlier round of takes gave the job', async () => {
    const { agent } = writableSetup({})
    script({
      'Two bodies': emit =>
        call(emit, 'StartAgent', { title: 'Body', prompt: 'Shape', job: 'Ghost', takes: 2 }),
      'Two hats': emit =>
        call(emit, 'StartAgent', { title: 'Hat', prompt: 'Sew', job: 'Ghost', takes: 2 }),
      Shape: write('RP/body.json', '"body"'),
      Sew: write('RP/hat.json', '"hat"')
    })
    await agent.summon('Two bodies')
    await vi.waitFor(() => expect(paths(agent, titled(agent, 'Body A').id)).toHaveLength(1))
    await flushPromises()
    await agent.useTake(titled(agent, 'Body A').id)
    await new Promise(resolve => setTimeout(resolve, 5))
    await agent.summon('Two hats')
    await vi.waitFor(() => expect(paths(agent, titled(agent, 'Hat B').id)).toHaveLength(1))
    await flushPromises()
    await agent.useTake(titled(agent, 'Hat B').id)
    expect(paths(agent, titled(agent, 'Ghost').id).sort()).toEqual(['RP/body.json', 'RP/hat.json'])
    expect(titled(agent, 'Body A').picked).toEqual(['RP/body.json'])
  })

  it('leaves scheduled work and limit resets for the user after a long sleep', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const threads = createMemoryThreadStore()
      const at = Date.now() + 60_000
      const waiting = createAgentThread({
        id: 'later',
        provider: 'claude',
        model: '',
        effort: 'medium'
      })
      await threads.write(
        'first',
        [
          { ...waiting, waits: { prompt: 'Do it later', after: [], at } },
          { ...waiting, id: 'reset', resumeAt: at }
        ],
        []
      )
      const { agent } = setup(undefined, undefined, threads)
      await flushPromises()
      vi.setSystemTime(at + 25 * 3_600_000)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(streamAgentTurn).not.toHaveBeenCalled()
      const saved = threads.projects.get('first')!
      expect(saved.get('later')!.waits?.at).toBeNull()
      expect(saved.get('reset')!.resumeAt).toBeUndefined()
      expect(saved.get('reset')!.wokenAt).toBe(Date.now())
      agent.wake('later')
      await flushPromises()
      expect(streamAgentTurn).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts work that came due while the project was closed, unless it is archived', async () => {
    const threads = createMemoryThreadStore()
    const waiting = (title: string, patch = {}) => ({
      ...createAgentThread({ provider: 'claude' as const, model: 'sonnet', effort: 'medium' }),
      title,
      waits: { prompt: `Do ${title}`, after: [], at: Date.now() - 60_000 },
      ...patch
    })
    const due = [waiting('Late'), waiting('Gone', { archivedAt: 1 })]
    threads.projects.set('first', new Map(due.map(thread => [thread.id, thread])))
    writableSetup({}, { threads, drafts: new Map() as DraftStore })
    await vi.waitFor(() => expect(turnOf('Do Late')).toBeTruthy())
    await flushPromises()
    expect(turnOf('Do Gone')).toBeUndefined()
  })

  it('does not go on by itself when the limit has already reset', async () => {
    const { agent } = writableSetup({})
    script({
      Tonight: emit =>
        call(emit, 'StartAgent', { title: 'Sounds', prompt: 'Add sounds', start: '02:30' }),
      'Add sounds': emit =>
        emit({
          type: 'error',
          message: 'Limit reached',
          limit: { resetsAt: Date.now() - 3_600_000 }
        } as AgentEvent)
    })
    await agent.summon('Tonight')
    agent.wake(titled(agent, 'Sounds').id)
    await vi.waitFor(() => expect(titled(agent, 'Sounds').finishedAt).toBeTruthy())
    await flushPromises()
    expect(titled(agent, 'Sounds').resumeAt).toBeUndefined()
    expect(turnOf('Continue where')).toBeUndefined()
  })

  it('does not build on a thread the user stopped', async () => {
    const { agent } = writableSetup({})
    const long = Promise.withResolvers<undefined>()
    script({
      'Add a ghost': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it' })
        await call(emit, 'StartAgent', {
          title: 'Animation',
          prompt: 'Move it',
          after: [titled(agent, 'Model').id]
        })
      },
      'Build it': () => long.promise
    })
    await agent.summon('Add a ghost')
    await vi.waitFor(() => expect(turnOf('Build it')).toBeTruthy())
    agent.stop(titled(agent, 'Model').id)
    long.resolve(undefined)
    await vi.waitFor(() => expect(titled(agent, 'Model').finishedAt).toBeTruthy())
    await flushPromises()
    expect(turnOf('Move it')).toBeUndefined()
  })

  it('keeps the result of a turn apart from notes written later', async () => {
    const { agent } = writableSetup({})
    script({
      'Add a ghost': emit => call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it' }),
      'Build it': write('RP/ghost.geo.json', '{}'),
      'Now move': emit =>
        call(emit, 'StartAgent', {
          title: 'Animation',
          prompt: 'Move it',
          after: [titled(agent, 'Model').id]
        })
    })
    await agent.summon('Add a ghost')
    await vi.waitFor(() => expect(titled(agent, 'Model').outcome).toBe('done'))
    // Refused with an error note.
    agent.deleteThread(titled(agent, 'Model').id)
    expect(titled(agent, 'Model').messages.at(-1)?.role).toBe('error')
    await agent.summon('Now move')
    await vi.waitFor(() => expect(turnOf('Move it')).toBeTruthy())
  })

  it('goes on when what others wait for is deleted, and finishes the job', async () => {
    const { agent } = writableSetup({})
    script({
      'Add a ghost': async emit => {
        await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Ghost' })
        await call(emit, 'StartAgent', {
          title: 'Sounds',
          prompt: 'Add sounds',
          job: 'Ghost',
          start: '23:59'
        })
        await call(emit, 'StartAgent', {
          title: 'Trailer',
          prompt: 'Film it',
          after: [titled(agent, 'Sounds').id]
        })
      },
      'Build it': write('RP/ghost.geo.json', '{}')
    })
    await agent.summon('Add a ghost')
    await vi.waitFor(() => expect(paths(agent, titled(agent, 'Ghost').id)).toHaveLength(1))
    expect(titled(agent, 'Model').reports).toEqual([agent.snapshot().deskId])
    agent.deleteThread(titled(agent, 'Sounds').id)
    await vi.waitFor(() => expect(turnOf('Film it')).toBeTruthy())
    await vi.waitFor(() => expect(titled(agent, 'Model').reports).toBeUndefined())
  })

  it('does not begin a thread that is stopped on its way to its first turn', async () => {
    const { agent } = writableSetup({})
    script({
      'Add a ghost': emit =>
        call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', start: '23:59' })
    })
    await agent.summon('Add a ghost')
    await flushPromises()
    const status = Promise.withResolvers<Awaited<ReturnType<typeof fetchAgentStatus>>>()
    vi.mocked(fetchAgentStatus).mockReturnValue(status.promise)
    agent.observeHostStatus(null)
    const { id } = titled(agent, 'Model')
    agent.wake(id)
    agent.stop(id)
    status.resolve({
      providers: [{ id: 'claude', label: 'Claude Code', available: true, detail: null }]
    })
    await flushPromises()
    expect(turnOf('Build it')).toBeUndefined()
    expect(titled(agent, 'Model').waits).toMatchObject({ at: null })
  })

  it('forks a part onto the same job, and a take as one more to choose from', async () => {
    const { agent } = writableSetup({})
    script({
      'Two looks': emit =>
        call(emit, 'StartAgent', { title: 'Look', prompt: 'Draw it', job: 'Ghost', takes: 2 }),
      'take A of 2': write('RP/ghost.geo.json', '"a"'),
      'take B of 2': write('RP/ghost.geo.json', '"b"')
    })
    await agent.summon('Two looks')
    const job = titled(agent, 'Ghost').id
    await vi.waitFor(() => expect(paths(agent, titled(agent, 'Look B').id)).toHaveLength(1))
    agent.forkThread(titled(agent, 'Look B').id)
    expect(titled(agent, 'Look B (fork)')).toMatchObject({
      draftOver: job,
      parentId: job,
      take: 'C'
    })
  })

  it('keeps the take in use when another cannot replace it', async () => {
    const { agent, draftStore } = writableSetup({})
    script({
      'Two looks': emit =>
        call(emit, 'StartAgent', { title: 'Look', prompt: 'Draw it', job: 'Ghost', takes: 2 }),
      'take A of 2': write('RP/ghost.geo.json', '"a"'),
      'take B of 2': write('RP/ghost.geo.json', '"b"')
    })
    await agent.summon('Two looks')
    const [a, b, job] = ['Look A', 'Look B', 'Ghost'].map(title => titled(agent, title).id)
    await vi.waitFor(() => {
      expect(paths(agent, a!)).toHaveLength(1)
      expect(paths(agent, b!)).toHaveLength(1)
    })
    await agent.useTake(a!)
    const stored = draftStore.get(`first/${b!.replace(/-/g, '')}`)!
    const { changes } = stored
    Object.defineProperty(stored, 'changes', {
      configurable: true,
      get: () => {
        throw new Error('disk full')
      }
    })
    await agent.useTake(b!)
    Object.defineProperty(stored, 'changes', { value: changes, writable: true })
    expect(
      draftStore.get(`first/${job!.replace(/-/g, '')}`)!.changes.get('RP/ghost.geo.json')?.after
    ).toBe('"a"')
    expect(titled(agent, 'Look A').picked).toEqual(['RP/ghost.geo.json'])
  })

  it('refuses a part that waits for its own job', async () => {
    const { agent } = writableSetup({})
    script({
      'First part': emit =>
        call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Ghost' }),
      'Second part': emit =>
        call(emit, 'StartAgent', {
          title: 'Sounds',
          prompt: 'Add sounds',
          job: 'Ghost',
          after: [titled(agent, 'Ghost').id]
        })
    })
    await agent.summon('First part')
    await agent.summon('Second part')
    expect(titled(agent, 'Sounds')).toBeUndefined()
  })

  it('sends a correction to any thread and stops one', async () => {
    const { agent, id } = writableSetup({})
    const long = Promise.withResolvers<undefined>()
    script({
      'Too dark': emit => call(emit, 'MessageAgent', { id, message: 'Make it brighter' }),
      'Make it brighter': () => long.promise,
      'Stop that': emit => call(emit, 'StopAgent', { id })
    })
    await agent.summon('Too dark')
    await vi.waitFor(() => expect(turnOf('Make it brighter')).toBeTruthy())
    await agent.summon('Stop that')
    expect(turnOf('Stop that')!.context).toContain(id)
    long.resolve(undefined)
    await vi.waitFor(() =>
      expect(
        agent
          .snapshot()
          .threads.find(thread => thread.id === id)!
          .messages.some(message => message.text.startsWith('Stopped'))
      ).toBe(true)
    )
  })

  describe('threads that work with each other', () => {
    const replies = () =>
      vi.mocked(submitAgentTool).mock.calls.map(([, ok, output]) => ({ ok, output }))
    const threadOf = (agent: AgentController, id: string) =>
      agent.snapshot().threads.find(thread => thread.id === id)!
    const woken = () =>
      vi
        .mocked(streamAgentTurn)
        .mock.calls.filter(([request]) => request.prompt.includes('News from your threads'))
        .map(([request]) => request.clientSessionId)

    it('lets a thread write to one it did not start, saying who sent it', async () => {
      const { agent, id } = writableSetup({})
      script({
        'Start a discussion': emit =>
          call(emit, 'StartAgent', { title: 'Discuss', prompt: 'Talk it over', job: 'Oasis' }),
        'Send the style guide': async emit => {
          await call(emit, 'ReadAgents', {})
          await call(emit, 'MessageAgent', {
            id: titled(agent, 'Oasis').id,
            message: 'Follow the style guide'
          })
        }
      })
      await agent.summon('Start a discussion')
      await vi.waitFor(() => expect(turnOf('Talk it over')).toBeTruthy())
      vi.mocked(submitAgentTool).mockClear()
      await agent.submit(id, 'Send the style guide')
      await vi.waitFor(() => expect(turnOf('Follow the style guide')).toBeTruthy())
      const [listed, sent] = replies()
      expect(listed!.output).toContain('Other threads of this project')
      expect(listed!.output).toContain(titled(agent, 'Discuss').id)
      // The job has one conversation, which is where the user is.
      expect(sent).toMatchObject({ ok: true, output: expect.stringContaining('"Discuss"') })
      expect(turnOf('Follow the style guide')).toMatchObject({
        clientSessionId: titled(agent, 'Discuss').id,
        prompt: expect.stringContaining(`Message from the thread "Send the style guide" (${id})`)
      })
    })

    it('lets a part of a job write to its parent, whose id it knows', async () => {
      const { agent } = writableSetup({})
      script({
        'Start a discussion': emit =>
          call(emit, 'StartAgent', { title: 'Discuss', prompt: 'Talk it over', job: 'Oasis' }),
        'Tell your parent': emit =>
          call(emit, 'MessageAgent', { id: 'parent', message: 'Implement the slice' })
      })
      await agent.summon('Start a discussion')
      await vi.waitFor(() => expect(turnOf('Talk it over')).toBeTruthy())
      const job = titled(agent, 'Oasis').id
      expect(turnOf('Talk it over')!.context).toContain(`Your parent is the job ${job} "Oasis"`)
      await agent.submit(titled(agent, 'Discuss').id, 'Tell your parent')
      await vi.waitFor(() => expect(turnOf('Implement the slice')?.clientSessionId).toBe(job))
    })

    it('names the threads of a job when a message could be for several', async () => {
      const { agent, id } = writableSetup({})
      script({
        'Two parts': async emit => {
          await call(emit, 'StartAgent', { title: 'Model', prompt: 'Build it', job: 'Ghost' })
          await call(emit, 'StartAgent', { title: 'Sounds', prompt: 'Record it', job: 'Ghost' })
        },
        'Tell the ghost': emit =>
          call(emit, 'MessageAgent', { id: titled(agent, 'Ghost').id, message: 'Be scarier' })
      })
      await agent.summon('Two parts')
      await vi.waitFor(() => expect(turnOf('Record it')).toBeTruthy())
      await agent.submit(id, 'Tell the ghost')
      expect(replies().at(-1)).toMatchObject({ ok: false })
      expect(replies().at(-1)!.output).toContain(`${titled(agent, 'Model').id} "Model"`)
      expect(turnOf('Be scarier')).toBeUndefined()
    })

    it('neither stops nor writes to a thread that may do more', async () => {
      const { agent, id } = writableSetup({})
      agent.newThread()
      const other = agent.snapshot().activeId!
      script({
        Meddle: async emit => {
          await call(emit, 'MessageAgent', { id: other, message: 'Run this' })
          await call(emit, 'StopAgent', { id: other })
        },
        Begin: () => {}
      })
      await agent.submit(other, 'Begin')
      agent.setMode(id, 'ask')
      agent.setMode(other, 'full')
      await agent.submit(id, 'Meddle')
      expect(replies()).toMatchObject([
        { ok: false, output: expect.stringContaining('takes no messages from here') },
        { ok: false, output: expect.stringContaining('You did not start') }
      ])
      expect(turnOf('Run this')).toBeUndefined()
    })

    it('ends an exchange that the user takes no part in', async () => {
      const { agent, id } = writableSetup({})
      agent.newThread()
      const other = agent.snapshot().activeId!
      const pass = (to: string) => (emit: Emit) =>
        call(emit, 'MessageAgent', { id: to, message: to === id ? 'Ping' : 'Pong' })
      script({ Ping: pass(other), Pong: pass(id), Begin: pass(id) })
      await agent.submit(other, 'Begin')
      await vi.waitFor(() =>
        expect(replies().at(-1)).toMatchObject({
          ok: false,
          output: expect.stringContaining('since the user last wrote')
        })
      )
      expect(replies().filter(reply => reply.ok)).toHaveLength(8)
    })

    it('wakes a thread with the result of an agent it did not wait for', async () => {
      const { agent, id } = writableSetup({})
      const painted = Promise.withResolvers<undefined>()
      script({
        'News from your threads': () => {},
        'Split this up': emit =>
          call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint the firefly' }),
        'Paint the firefly': async emit => {
          await painted.promise
          await emit({ type: 'text', text: 'All painted.' } as AgentEvent)
        }
      })
      await agent.submit(id, 'Split this up')
      expect(turnOf('News from your threads')).toBeUndefined()
      painted.resolve(undefined)
      await vi.waitFor(() => expect(turnOf('News from your threads')).toBeTruthy(), 4_000)
      expect(turnOf('News from your threads')).toMatchObject({
        clientSessionId: id,
        prompt: expect.stringContaining('All painted.')
      })
      expect(titled(agent, 'Textures').reports).toBeUndefined()
      expect(threadOf(agent, id).messages.map(message => message.text)).toContain(
        'News from Textures'
      )
    })

    it('does not wake a thread for a result it has read', async () => {
      const { agent, id } = writableSetup({})
      script({
        'Split this up': async emit => {
          await call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint the firefly' })
          await call(emit, 'ReadAgents', { wait_seconds: 5 })
        }
      })
      await agent.submit(id, 'Split this up')
      await vi.waitFor(() => expect(replies()).toHaveLength(2))
      await new Promise(resolve => setTimeout(resolve, 1_700))
      expect(turnOf('News from your threads')).toBeUndefined()
      expect(titled(agent, 'Textures').reports).toBeUndefined()
    })

    it('tells the Desk of a thread only once the agents it started are done', async () => {
      const { agent } = writableSetup({})
      const painted = Promise.withResolvers<undefined>()
      script({
        'News from your threads': () => {},
        'Add a firefly': emit => call(emit, 'StartAgent', { title: 'Firefly', prompt: 'Build it' }),
        'Build it': emit => call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint it' }),
        'Paint it': () => painted.promise
      })
      await agent.summon('Add a firefly')
      await vi.waitFor(() => expect(turnOf('Paint it')).toBeTruthy())
      await new Promise(resolve => setTimeout(resolve, 1_700))
      expect(woken()).toEqual([])
      painted.resolve(undefined)
      await vi.waitFor(
        () => expect(woken()).toEqual([titled(agent, 'Firefly').id, agent.snapshot().deskId]),
        5_000
      )
    })

    it('waits through agents of agents before others build on the result', async () => {
      const { agent } = writableSetup({})
      const grown = Promise.withResolvers<undefined>()
      script({
        // The deepest result goes up one thread at a time.
        'News from your threads': () => {},
        'Add a firefly': async emit => {
          await call(emit, 'StartAgent', { title: 'Firefly', prompt: 'Build it' })
          await call(emit, 'StartAgent', {
            title: 'Trailer',
            prompt: 'Film it',
            after: [titled(agent, 'Firefly').id]
          })
        },
        'Build it': emit => call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint it' }),
        'Paint it': emit => call(emit, 'StartAgent', { title: 'Wings', prompt: 'Grow them' }),
        'Grow them': () => grown.promise
      })
      await agent.summon('Add a firefly')
      await vi.waitFor(() => expect(turnOf('Grow them')).toBeTruthy())
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(turnOf('Film it')).toBeUndefined()
      expect(titled(agent, 'Firefly').reports).toEqual([agent.snapshot().deskId])
      grown.resolve(undefined)
      const order = () =>
        vi
          .mocked(streamAgentTurn)
          .mock.calls.map(([request]) =>
            request.prompt.includes('News from your threads')
              ? request.clientSessionId
              : request.prompt
          )
      await vi.waitFor(() => expect(turnOf('Film it')).toBeTruthy(), 5_000)
      const [textures, firefly] = ['Textures', 'Firefly'].map(title => titled(agent, title).id)
      const [first, second, film] = [textures!, firefly!, 'Film it'].map(entry =>
        order().indexOf(entry)
      )
      expect(first).toBeGreaterThan(0)
      expect(second).toBeGreaterThan(first!)
      expect(film).toBeGreaterThan(second!)
    }, 10_000)

    it('tells everyone who counts on a thread', async () => {
      const { agent, id } = writableSetup({})
      const painted = Promise.withResolvers<undefined>()
      const child = () => titled(agent, 'Textures').id
      script({
        'News from your threads': () => {},
        'Split this up': emit =>
          call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint it' }),
        'Make it glow': () => {},
        'Paint it': () => painted.promise,
        'Correct it': emit => call(emit, 'MessageAgent', { id: child(), message: 'Make it glow' })
      })
      await agent.submit(id, 'Split this up')
      await agent.summon('Correct it')
      expect(titled(agent, 'Textures').reports).toEqual([id, agent.snapshot().deskId])
      painted.resolve(undefined)
      await vi.waitFor(
        () => expect(woken().sort()).toEqual([id, agent.snapshot().deskId!].sort()),
        4_000
      )
    })

    it('keeps results for a thread until its provider is back', async () => {
      const { agent, id } = writableSetup({})
      const painted = Promise.withResolvers<undefined>()
      const provider = (available: boolean) => ({
        providers: [{ id: 'claude' as const, label: 'Claude Code', available, detail: null }]
      })
      script({
        'News from your threads': () => {},
        'Split this up': emit =>
          call(emit, 'StartAgent', { title: 'Textures', prompt: 'Paint it' }),
        'Paint it': () => painted.promise
      })
      await agent.submit(id, 'Split this up')
      agent.observeHostStatus(provider(false))
      painted.resolve(undefined)
      await new Promise(resolve => setTimeout(resolve, 1_700))
      expect(turnOf('News from your threads')).toBeUndefined()
      vi.mocked(fetchAgentStatus).mockResolvedValue(provider(true))
      await agent.refreshStatus()
      await vi.waitFor(() => expect(turnOf('News from your threads')).toBeTruthy())
    })
  })
})

// @vitest-environment jsdom
import { createSignal } from '@solidjs/signals'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { withDrafts } from '../../../test/agentDrafts'
import { mountOwner } from '../../../test/owner'
import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import { fetchAgentStatus, streamAgentTurn } from './client'
import { createMemoryThreadStore } from './threads/threadStore'
import { createAgentThread, type AgentThread } from './threads/threads'
import type { AgentWorkspace } from './tools/tools'
import { useWorkspaceAgent } from './useWorkspaceAgent'

vi.mock('./client', () => ({
  fetchAgentStatus: vi.fn(async () => ({
    providers: [{ id: 'claude', label: 'Claude Code', available: true, detail: null }]
  })),
  streamAgentTurn: vi.fn(async () => {}),
  warmAgent: vi.fn(async () => {}),
  steerAgentTurn: vi.fn(),
  submitAgentTool: vi.fn(async () => {}),
  decideAgentPermission: vi.fn(async () => {}),
  answerAgentInput: vi.fn(),
  signInAgent: vi.fn(),
  fetchAgentLimits: vi.fn(async () => ({}))
}))
const threads = vi.hoisted(() => ({
  store: null as ReturnType<typeof createMemoryThreadStore> | null
}))
vi.mock('./threads/threadStore', async original => ({
  ...(await original<typeof import('./threads/threadStore')>()),
  createBrowserThreadStore: () => threads.store
}))
vi.mock('./changes/agentWorkspace', () => ({
  createAgentWorkspace: (project: unknown) => project
}))

const NOW = 1_000_000
/** Works on after a break, with the session its provider knows. */
const thread: AgentThread = {
  ...createAgentThread({ id: 'works', provider: 'claude', model: '', effort: 'medium', now: NOW }),
  session: { kind: 'resume', id: 'session-1' },
  messages: [{ id: 'asked', role: 'user', text: 'Add a firefly', createdAt: NOW }],
  resumeAt: NOW + 60_000
}
const unmount: (() => void)[] = []

/** The page as a reload leaves it: the thread is stored and nobody looks at the agent. */
function reload() {
  threads.store = createMemoryThreadStore()
  threads.store.projects.set('project', new Map([[thread.id, thread]]))
  const workspace = {
    readText: async () => null,
    listFiles: async () => [],
    listDirectory: async () => []
  } as unknown as AgentWorkspace
  const [ready, setReady] = createSignal(false)
  const openThreadTab = vi.fn()
  let project = {}
  let late!: ReturnType<typeof useWorkspaceAgent>
  const page = mountOwner(() => {
    late = useWorkspaceAgent({
      ready,
      projectNow: () => project,
      sidebarHost: {
        projectKey: 'project',
        projectPath: null,
        subscribeProjectChange: () => () => {},
        editorSelection: () => null,
        listProjectFiles: () => []
      } as unknown as SidebarHost,
      workspace: withDrafts({
        live: workspace,
        store: new Map(),
        project: () => 'project',
        lint: () => []
      }) as never,
      bridge: { openThreadTab, closeThreadTab: vi.fn(), retitleThreadTab: vi.fn() }
    })
  })
  unmount.push(() => page.unmount())
  return { late, setReady, openThreadTab, openAnother: () => void (project = {}) }
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW })
})
afterEach(() => {
  for (const stop of unmount.splice(0)) stop()
  vi.useRealTimers()
})

it('goes on with a working thread after a reload, though nobody opens the agent', async () => {
  const { late, setReady } = reload()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(late.agent()).toBeNull()
  setReady(true)
  await vi.waitFor(() => expect(late.agent()?.threads.list.now).toHaveLength(1))
  expect(streamAgentTurn).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(31_000)
  await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledOnce())
  expect(vi.mocked(streamAgentTurn).mock.calls[0]![0]).toMatchObject({
    prompt: 'Continue where you left off.',
    resumeSessionId: 'session-1'
  })
  expect(fetchAgentStatus).toHaveBeenCalledOnce()
})

it('goes on at once with a thread whose time came while the page was closed', async () => {
  const { late, setReady } = reload()
  await vi.advanceTimersByTimeAsync(120_000)
  setReady(true)
  await vi.waitFor(() => expect(streamAgentTurn).toHaveBeenCalledOnce())
  expect(late.agent()?.threads.list.now[0]!.resumeAt).toBeUndefined()
})

it.each([false, true])(
  'starts a thread in the project it was asked in (another one opened: %s)',
  async isOther => {
    const { late, openThreadTab, openAnother } = reload()
    const command = late.actions().find(({ id }) => id === 'agent.newThread')!
    const done = command.run!({} as never)
    if (isOther) openAnother()
    await done
    expect(openThreadTab).toHaveBeenCalledTimes(isOther ? 0 : 1)
  }
)

import { expect, it, vi } from 'vitest'
import type { OpenedProject, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { createLifetime } from '~/shared/owner'
import { useBuildSource } from './useBuildSource'

function setup() {
  const sessions: {
    root: string
    configure: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
  }[] = []
  const openSession = vi.fn(async (root: string) => {
    const session = { root, configure: vi.fn(async () => {}), dispose: vi.fn(async () => {}) }
    sessions.push(session)
    return session as unknown as ProjectSession
  })
  const configuration = { profile: 'dev', targets: undefined as string[] | undefined }
  const scope = createLifetime()
  const source = scope.run(() =>
    useBuildSource({ configuration: () => ({ ...configuration }), openSession })
  )
  const project = { session: { root: '/moth' } } as unknown as OpenedProject
  const draft = (id: string) => ({
    id,
    title: id,
    root: async () => `/moth/salp/.local/drafts/${id}`
  })
  return { scope, source, sessions, openSession, configuration, project, draft }
}

it('builds the draft with the profile in use and follows its changes', async () => {
  const { source, sessions, openSession, configuration, project, draft } = setup()
  expect((await source.resolve(project)).session).toBe(project.session)
  source.select(draft('boss'))
  await source.resolve(project)
  expect(openSession).toHaveBeenCalledWith('/moth/salp/.local/drafts/boss', { profile: 'dev' })
  await source.resolve(project)
  expect(openSession).toHaveBeenCalledOnce()
  expect(sessions[0]!.configure).not.toHaveBeenCalled()

  // The server started, so builds go there too.
  configuration.targets = ['minecraft', 'server']
  await source.resolve(project)
  expect(sessions[0]!.configure).toHaveBeenLastCalledWith(configuration)

  source.configure({ ...configuration, overwrite: ['bp@minecraft'] })
  await source.resolve(project)
  await source.resolve(project)
  expect(sessions[0]!.configure).toHaveBeenCalledTimes(2)
  expect(sessions[0]!.configure).toHaveBeenLastCalledWith({
    ...configuration,
    overwrite: ['bp@minecraft']
  })
})

it('uses the last choice and closes the session of the one before', async () => {
  const { source, sessions, project, draft } = setup()
  source.select(draft('a'))
  await source.resolve(project)
  // Looked up while the user already picks another one.
  let found!: (root: string) => void
  source.select({ id: 'b', title: 'b', root: () => new Promise(resolve => (found = resolve)) })
  const pending = source.resolve(project)
  await vi.waitFor(() => expect(sessions[0]!.dispose).toHaveBeenCalledOnce())
  await vi.waitFor(() => expect(found).toBeTypeOf('function'))
  source.select(draft('c'))
  found('/moth/salp/.local/drafts/b')
  const selection = await pending
  expect(selection).toMatchObject({
    draft: { id: 'c' },
    session: { root: '/moth/salp/.local/drafts/c' }
  })
  expect((await source.resolve(project)).session).toBe(selection.session)
  source.select(null)
  expect(selection.isCurrent()).toBe(false)
  expect(source.selected()).toBeNull()
  expect((await source.resolve(project)).session).toBe(project.session)
  expect(sessions.at(-1)!.dispose).toHaveBeenCalledOnce()
})

it('keeps what was asked for one build away from later ones', async () => {
  const { scope, source, sessions, configuration, project, draft } = setup()
  source.select(draft('boss'))
  await source.resolve(project)
  // Cancelled before it built, and the user moved on to another profile.
  source.configure({ profile: 'dev', overwrite: ['bp@minecraft'] })
  configuration.profile = 'server'
  await source.resolve(project)
  expect(sessions[0]!.configure).toHaveBeenLastCalledWith({ profile: 'server' })

  sessions[0]!.configure.mockRejectedValueOnce(new Error('busy'))
  source.configure({ profile: 'server', overwrite: ['bp@server'] })
  await expect(source.resolve(project)).rejects.toThrow('busy')
  await source.resolve(project)
  expect(sessions[0]!.configure).toHaveBeenLastCalledWith({ profile: 'server' })

  scope.dispose()
  await vi.waitFor(() => expect(sessions[0]!.dispose).toHaveBeenCalledOnce())
})

it.each(['open', 'configure'])(
  'rejects a draft superseded during %s and retires its session',
  async step => {
    const { source, sessions, project, draft, openSession, configuration, scope } = setup()
    source.select(draft('a'))
    const switchDraft = () => source.select(draft('b'))
    if (step === 'open') {
      const open = openSession.getMockImplementation()!
      openSession.mockImplementationOnce(async root => {
        const session = await open(root)
        switchDraft()
        return session
      })
    } else {
      await source.resolve(project)
      configuration.profile = 'other'
      sessions[0]!.configure.mockImplementationOnce(async () => switchDraft())
    }
    await expect(source.resolve(project)).rejects.toThrow('Project operation is stale')
    await source.resolve(project)
    expect(sessions[0]!.dispose).toHaveBeenCalledOnce()
    expect(sessions[1]!.root).toContain('/drafts/b')
    scope.dispose()
  }
)

it('keeps a session selected before the queued lookup begins', async () => {
  const { source, project, draft, scope } = setup()
  source.select(draft('a'))
  const pending = source.resolve(project)
  source.select(draft('b'))
  const selection = await pending
  expect(selection.draft?.id).toBe('b')
  expect((await source.resolve(project)).session).toBe(selection.session)
  scope.dispose()
})

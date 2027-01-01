import { expect, it, vi } from 'vitest'
import type { OpenedProject, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { createLifetime } from '~/runtime/owner'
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
  expect(await source.session(project)).toBe(project.session)
  source.select(draft('boss'))
  await source.session(project)
  expect(openSession).toHaveBeenCalledWith('/moth/salp/.local/drafts/boss', { profile: 'dev' })
  await source.session(project)
  expect(openSession).toHaveBeenCalledOnce()
  expect(sessions[0]!.configure).not.toHaveBeenCalled()

  // The server started, so builds go there too.
  configuration.targets = ['minecraft', 'server']
  await source.session(project)
  expect(sessions[0]!.configure).toHaveBeenLastCalledWith(configuration)

  source.configure({ ...configuration, overwrite: ['bp@minecraft'] })
  await source.session(project)
  await source.session(project)
  expect(sessions[0]!.configure).toHaveBeenCalledTimes(2)
  expect(sessions[0]!.configure).toHaveBeenLastCalledWith({
    ...configuration,
    overwrite: ['bp@minecraft']
  })
})

it('uses the last choice and closes the session of the one before', async () => {
  const { source, sessions, project, draft } = setup()
  source.select(draft('a'))
  await source.session(project)
  // Looked up while the user already picks another one.
  let found!: (root: string) => void
  source.select({ id: 'b', title: 'b', root: () => new Promise(resolve => (found = resolve)) })
  const pending = source.session(project)
  await vi.waitFor(() => expect(sessions[0]!.dispose).toHaveBeenCalledOnce())
  await vi.waitFor(() => expect(found).toBeTypeOf('function'))
  source.select(draft('c'))
  found('/moth/salp/.local/drafts/b')
  expect(await pending).toMatchObject({ root: '/moth/salp/.local/drafts/c' })
  source.select(null)
  expect(source.selected()).toBeNull()
  expect(await source.session(project)).toBe(project.session)
  expect(sessions.at(-1)!.dispose).toHaveBeenCalledOnce()
})

it('keeps what was asked for one build away from later ones', async () => {
  const { scope, source, sessions, configuration, project, draft } = setup()
  source.select(draft('boss'))
  await source.session(project)
  // Cancelled before it built, and the user moved on to another profile.
  source.configure({ profile: 'dev', overwrite: ['bp@minecraft'] })
  configuration.profile = 'server'
  await source.session(project)
  expect(sessions[0]!.configure).toHaveBeenLastCalledWith({ profile: 'server' })

  sessions[0]!.configure.mockRejectedValueOnce(new Error('busy'))
  source.configure({ profile: 'server', overwrite: ['bp@server'] })
  await expect(source.session(project)).rejects.toThrow('busy')
  await source.session(project)
  expect(sessions[0]!.configure).toHaveBeenLastCalledWith({ profile: 'server' })

  scope.dispose()
  await vi.waitFor(() => expect(sessions[0]!.dispose).toHaveBeenCalledOnce())
})

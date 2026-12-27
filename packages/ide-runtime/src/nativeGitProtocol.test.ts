import { protocolInfoEnvelope } from './test/serviceFixtures'
import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salpland/protocol'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => invoke(...args))
}))

beforeEach(() => {
  vi.resetModules()
  invoke.mockReset()
})

it('rejects the previous flat-envelope host before every Git operation', async () => {
  invoke.mockResolvedValue(
    protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION - 1, capabilities: [] })
  )
  const { createNativeGit } = await import('./tauriAdapter')
  const git = createNativeGit('/tmp/project')
  const calls = [
    () => git.status(),
    () => git.init(),
    () => git.diff(),
    () => git.stage(['a']),
    () => git.unstage(['a']),
    () => git.discard(['a']),
    () => git.applySelection('a', '', [1], false),
    () => git.resolveConflict('a', 'ours'),
    () => git.merge('continue'),
    () => git.rebase('abort'),
    () => git.commit('message'),
    () => git.branches(),
    () => git.checkout('main'),
    () => git.createBranch('feature'),
    () => git.deleteBranch('feature'),
    () => git.history(),
    () => git.remotes(),
    () => git.fetch(),
    () => git.pull(),
    () => git.push(),
    () => git.publishPlan(),
    () =>
      git.publish({
        remote: 'origin',
        newRemoteUrl: null,
        pushUrls: ['/tmp/origin.git'],
        branch: 'main',
        head: 'abc'
      })
  ]
  for (const call of calls)
    await expect(call()).rejects.toMatchObject({ code: 'protocol-mismatch' })
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch'])
})

it('checks the version once before dispatching generated Git envelopes', async () => {
  invoke.mockImplementation(async (_command, args) =>
    args.request.request.type === 'protocolInfo'
      ? protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: [] })
      : { domain: 'git', response: { type: 'operation', output: '' } }
  )
  const { createNativeGit } = await import('./tauriAdapter')
  const git = createNativeGit('/tmp/project')
  await git.init()
  await git.commit('message')
  expect(invoke.mock.calls.map(([command]) => command)).toEqual([
    'salp_dispatch',
    'salp_dispatch',
    'salp_dispatch'
  ])
  expect(invoke.mock.calls[2]?.[1]).toEqual({
    request: {
      domain: 'git',
      request: { type: 'commit', rootPath: '/tmp/project', message: 'message' }
    }
  })
})

import { afterEach, expect, it, vi } from 'vite-plus/test'
import type { GitDiff, Request } from '@salpland/protocol'
const ports = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('./nativeProtocol', () => ({ ensureNativeProtocol: vi.fn() }))
vi.mock('./nativeInvoke', async () => ({
  nativeInvoke: (await import('./test/serviceFixtures')).framedInvoke((...args) =>
    ports.invoke(...args)
  )
}))
import { createNativeGit } from './tauriAdapter'
afterEach(() => vi.resetAllMocks())
it('sends service envelopes including explicit nullable Git paths', async () => {
  ports.invoke.mockImplementation(async (_command, args) => {
    const request = args.request as Extract<Request, { domain: 'git' }>
    const type = request.request.type
    return {
      domain: 'git',
      response:
        type === 'history'
          ? { type: 'history', entries: [] }
          : { type: type === 'status' || type === 'diff' ? type : 'operation', output: '' }
    }
  })
  const git = createNativeGit('/tmp/project')
  await git.status()
  await git.diff()
  await git.history()
  await git.stage(['BP/a.json'])
  await git.checkout('feature')
  await git.commit('message')
  await git.applySelection('BP/a.json', 'reviewed patch', [7, 8], false)
  await git.resolveConflict('BP/a.json', 'theirs')
  await git.merge('continue')
  await git.rebase('abort')
  expect(ports.invoke.mock.calls).toEqual(
    [
      { type: 'status' },
      { type: 'diff', path: null, staged: false, originalPath: null },
      { type: 'history', path: null, limit: 50 },
      { type: 'stage', paths: ['BP/a.json'] },
      { type: 'checkoutBranch', name: 'feature' },
      { type: 'commit', message: 'message' },
      {
        type: 'applySelection',
        path: 'BP/a.json',
        expectedPatch: 'reviewed patch',
        selectedLines: [7, 8],
        staged: false
      },
      { type: 'resolveConflict', path: 'BP/a.json', resolution: 'theirs' },
      { type: 'merge', action: 'continue' },
      { type: 'rebase', action: 'abort' }
    ].map(request => [
      'salp_dispatch',
      { request: { domain: 'git', request: { rootPath: '/tmp/project', ...request } } }
    ])
  )
})
it('reads index text with one narrow request', async () => {
  ports.invoke.mockResolvedValue({ domain: 'git', response: { type: 'indexText', text: 'staged' } })
  const git = createNativeGit('/tmp/project')
  expect(await git.indexText('BP/a.json')).toBe('staged')
  expect(ports.invoke.mock.calls).toEqual([
    [
      'salp_dispatch',
      {
        request: {
          domain: 'git',
          request: { type: 'indexText', rootPath: '/tmp/project', path: 'BP/a.json' }
        }
      }
    ]
  ])
})

it('retains nullable binary-diff metadata without substituting text', async () => {
  const diff: GitDiff = {
    path: 'RP/textures/a.png',
    originalPath: null,
    staged: true,
    patch: '',
    original: null,
    modified: null,
    conflict: null,
    texture: { mime: 'image/png', before: null, after: new Uint8Array([1, 2, 3]) }
  }
  ports.invoke.mockResolvedValue({ domain: 'git', response: { type: 'diff', ...diff } })
  expect(await createNativeGit('/tmp/project').diff(diff.path!, true)).toMatchObject(diff)
})

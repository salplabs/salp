import { afterEach, expect, it, vi } from 'vite-plus/test'
import type { ScaffoldOptions } from './contracts'
import { toScaffoldRequest } from './scaffold'

const ports = vi.hoisted(() => ({ native: vi.fn(), browser: vi.fn() }))
vi.mock('./nativeProtocol', () => ({ ensureNativeProtocol: vi.fn() }))
vi.mock('./nativeInvoke', async () => ({
  nativeInvoke: (await import('./test/serviceFixtures')).framedInvoke((...args) =>
    ports.native(...args)
  )
}))
vi.mock('./languageOps', () => ({ languageScaffoldProject: ports.browser }))
import { scaffoldNativeProject } from './tauriAdapter'
import { scaffoldWebProject } from './webAdapter'

afterEach(() => vi.resetAllMocks())

const options: ScaffoldOptions = {
  name: 'Demo',
  packTypes: ['behaviorPack'],
  behaviorPackDependsOnResourcePack: false,
  resourcePackDependsOnBehaviorPack: false,
  description: '',
  author: '',
  targetVersion: '1.26.50',
  experimentalGameplay: {},
  individualFiles: [{ id: 'preset' }],
  addManifestMetadata: false,
  bdsProject: false,
  icon: { name: 'icon.png', mime: 'image/png', base64: 'encoded-png' }
}

it('strips icon-picker metadata and fills missing preset values without changing the form', () => {
  const request = toScaffoldRequest(options)
  expect(request.icon).toBe('encoded-png')
  expect(request.individualFiles).toEqual([{ id: 'preset', values: {} }])
  expect(options.icon?.name).toBe('icon.png')
  expect(options.individualFiles[0]?.values).toBeUndefined()
})

it('uses the same generated request in desktop and browser adapters', async () => {
  const result = { namespace: 'demo', packTypes: ['behaviorPack'] }
  ports.native.mockResolvedValue({ domain: 'project', response: { type: 'scaffolded', ...result } })
  ports.browser.mockResolvedValue(result)
  const root = {} as FileSystemDirectoryHandle
  expect(await scaffoldNativeProject('/tmp/Demo', options)).toMatchObject(result)
  expect(await scaffoldWebProject(root, options)).toBe(result)
  expect(ports.native).toHaveBeenCalledWith('salp_dispatch', {
    request: {
      domain: 'project',
      request: { type: 'scaffold', path: '/tmp/Demo', options: toScaffoldRequest(options) }
    }
  })
  expect(ports.browser).toHaveBeenCalledWith(root, toScaffoldRequest(options))
})

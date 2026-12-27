import { expect, it, vi } from 'vite-plus/test'
import { nativeInvoke } from './nativeInvoke'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

it('projects an unstructured transport failure through the host error contract', async () => {
  invoke.mockRejectedValueOnce(new Error('Transport unavailable'))
  await expect(nativeInvoke('protocol_info')).rejects.toMatchObject({
    name: 'HostFailure',
    code: 'internal',
    paths: [],
    causes: []
  })
})

it('preserves structured command failures', async () => {
  const failure = {
    code: 'permission-denied',
    message: 'Access revoked',
    paths: ['BP/a.json'],
    causes: ['Permission expired']
  }
  invoke.mockRejectedValueOnce(failure)
  await expect(
    nativeInvoke('read_project_file', { request: { projectPath: '/project', path: 'BP/a.json' } })
  ).rejects.toMatchObject(failure)
})

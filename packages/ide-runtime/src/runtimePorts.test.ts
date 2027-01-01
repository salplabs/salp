import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { createHostRuntimePorts } from './runtimePorts'
import { detectRuntimeKind, resetRuntimeKindForTests } from './runtimeKind'

const adapters = vi.hoisted(() => ({ native: vi.fn(), web: vi.fn() }))
vi.mock('./tauriAdapter', () => ({ openNativeProjectSession: adapters.native }))
vi.mock('./webAdapter', () => ({ openWebProjectSession: adapters.web }))

describe('project session ports', () => {
  afterEach(() => {
    resetRuntimeKindForTests()
  })

  it('rejects locations owned by another runtime', async () => {
    const web = createHostRuntimePorts('web').projectSession

    await expect(web.open({ kind: 'native', path: '/tmp/project' })).rejects.toThrow(/web runtime/i)
    resetRuntimeKindForTests()
    const tauri = createHostRuntimePorts('tauri').projectSession
    await expect(
      tauri.open({ kind: 'web', root: {} as FileSystemDirectoryHandle })
    ).rejects.toThrow(/native runtime/i)
  })

  it('opens lazy IDE sessions with saved sources in both runtimes', async () => {
    await createHostRuntimePorts('tauri').projectSession.open(
      { kind: 'native', path: '/project' },
      { mode: 'production', savedOnly: false }
    )
    expect(adapters.native).toHaveBeenCalledWith('/project', {
      mode: 'production',
      savedOnly: true,
      lazy: true
    })
    const root = {} as FileSystemDirectoryHandle
    resetRuntimeKindForTests()
    await createHostRuntimePorts('web').projectSession.open(
      { kind: 'web', root },
      { mode: 'debug' }
    )
    expect(adapters.web).toHaveBeenCalledWith(root, {
      mode: 'debug',
      savedOnly: true,
      lazy: true
    })
  })

  it('installs the kind when constructing host runtime ports', () => {
    const ports = createHostRuntimePorts('tauri')
    expect(ports.kind).toBe('tauri')
    expect(detectRuntimeKind()).toBe('tauri')
  })
})

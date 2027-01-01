import { expect, test, vi } from 'vite-plus/test'
import { spawn } from 'cross-spawn'

vi.mock('node:child_process', () => ({
  spawn(command) {
    if (command.endsWith('.cmd')) throw new Error('spawn EINVAL')
    throw new Error('unexpected direct spawn')
  }
}))
vi.mock('cross-spawn', () => ({ spawn: vi.fn(() => ({ on: vi.fn(), once: vi.fn() })) }))
vi.mock('./prepare-resources.mjs', () => ({ prepareResources: vi.fn() }))
vi.mock('./prepare-dev.mjs', () => ({ prepareDev: vi.fn() }))

test('dev-frontend uses the Windows launcher for pnpm', async () => {
  const mockProcess = Object.create(process, {
    platform: { value: 'win32' },
    argv: { value: ['node', 'dev-frontend'] },
    on: { value: vi.fn() }
  })
  vi.stubGlobal('process', mockProcess)
  try {
    await import('./dev-frontend.mjs')
    const [command, args] = spawn.mock.lastCall
    expect(command).toBe('pnpm')
    expect(args.slice(0, 3)).toEqual(['exec', 'vp', 'dev'])
  } finally {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  }
})

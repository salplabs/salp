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

test.each(['dev-frontend', 'dev-solid'])('%s uses the Windows launcher for pnpm', async script => {
  const mockProcess = Object.create(process, {
    platform: { value: 'win32' },
    argv: { value: ['node', script] },
    on: { value: vi.fn() }
  })
  vi.stubGlobal('process', mockProcess)
  try {
    if (script === 'dev-solid') await import('./dev-solid.mjs')
    else await import('./dev-frontend.mjs')
    const [command, args] = spawn.mock.lastCall
    expect(command).toBe('pnpm')
    expect(args.slice(0, 3)).toEqual(['exec', script === 'dev-solid' ? 'tauri' : 'vp', 'dev'])
  } finally {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  }
})

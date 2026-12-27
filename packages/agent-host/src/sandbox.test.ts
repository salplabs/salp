import { describe, expect, it } from 'vite-plus/test'
import { resolveAgentCwd } from './sandbox'

describe('agent sandbox', () => {
  it('keeps browser turns off the host process cwd', () => {
    expect(() => resolveAgentCwd('relative/path')).toThrow('native project folder')
    const first = resolveAgentCwd(null)
    const second = resolveAgentCwd(null)
    expect(first.writable).toBe(false)
    expect(first.cwd).not.toBe(second.cwd)
    expect(first.cwd).not.toBe(process.cwd())
    first.cleanup()
    second.cleanup()
  })
})

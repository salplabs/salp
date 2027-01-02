import { describe, expect, it } from 'vite-plus/test'
import { parseTurnRequest } from './protocol'

const request = {
  provider: 'claude' as const,
  model: 'sonnet' as const,
  effort: 'medium' as const,
  prompt: 'Fix the spawn rule',
  context: null,
  cwd: null,
  resumeSessionId: null,
  clientSessionId: '11111111-1111-1111-1111-111111111111',
  access: 'ask',
  webSearch: false
}

describe('agent protocol', () => {
  it('parses a turn and drops malformed payloads', () => {
    expect(parseTurnRequest({ ...request, cwd: '/tmp/pack' })?.cwd).toBe('/tmp/pack')
    expect(parseTurnRequest({ ...request, mode: 'ask' })).not.toHaveProperty('mode')
    expect(parseTurnRequest({ ...request, desk: true })).toMatchObject({ desk: true })
    expect(parseTurnRequest({ ...request, desk: 'yes' })).not.toHaveProperty('desk')
    expect(parseTurnRequest({ ...request, model: '' })).toBeNull()
    expect(parseTurnRequest({ ...request, provider: 'gpt' })).toBeNull()
    expect(parseTurnRequest({ ...request, effort: 'minimal' })).toBeNull()
  })
})

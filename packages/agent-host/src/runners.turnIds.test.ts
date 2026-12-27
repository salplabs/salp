import { describe, expect, it } from 'vite-plus/test'
import { createPermissionBroker } from './permissions'
import { createAgentRunner } from './runners'
import type { AgentTurnRequest } from './protocol'

const request: AgentTurnRequest = {
  provider: 'claude',
  model: 'sonnet',
  effort: 'medium',
  prompt: 'Fix the spawn rule',
  context: null,
  cwd: null,
  resumeSessionId: null,
  clientSessionId: '11111111-1111-1111-1111-111111111111',
  access: 'ask',
  webSearch: false
}

describe('createAgentRunner turn ids', () => {
  it('keeps repeated provider item IDs separate across resumed turns', async () => {
    const run = createAgentRunner({
      permissions: createPermissionBroker(),
      query: () =>
        (async function* () {
          yield { type: 'assistant', message: { content: [{ type: 'text', text: 'reply' }] } }
        })()
    })
    const replies: Array<{ id: string }> = []
    for (let turn = 0; turn < 2; turn += 1) {
      await run(
        { ...request, cwd: null },
        event => {
          if (event.type === 'text') replies.push(event)
        },
        new AbortController().signal
      )
    }
    expect(replies).toHaveLength(2)
    expect(replies[0]?.id).not.toBe(replies[1]?.id)
  })
})

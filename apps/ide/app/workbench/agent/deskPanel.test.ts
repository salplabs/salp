// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  closeAgents,
  resetAgent,
  script,
  turnOf,
  writableSetup,
  write
} from '../../../test/agentSession'
import { submitAgentTool } from './client'
import { threadReference } from './threads/references'

vi.mock('./client', () => import('../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('the Desk', () => {
  it('is one conversation beside the threads and cannot edit', async () => {
    const { agent, id } = writableSetup({})
    script({ Hello: write('BP/a.json', '{}') })
    await agent.desk.send('Hello')
    await agent.desk.send('Hello again')
    expect(agent.threads.list.now.filter(thread => thread.desk)).toHaveLength(1)
    expect(agent.threads.activeId.now).toBe(id)
    expect(turnOf('Hello')).toMatchObject({ desk: true, access: 'ask' })
    expect(vi.mocked(submitAgentTool).mock.calls[0]![1]).toBe(false)
    expect(agent.changes.findNow(agent.threads.deskNow()!.id)).toBeNull()
    expect(agent.actions.openNextWaiting()).toBeFalsy()
  })

  it('gives a selection its own thread and writes to a mentioned one directly', async () => {
    const { agent, host, id } = writableSetup({})
    script({})
    host.editorSelection = () => 'minecraft:health'
    agent.next.captureSelection()
    const asked = await agent.desk.send('What does this do?')
    expect(asked).not.toBe(agent.threads.deskNow()?.id)
    expect(agent.desk.shownId.now).toBe(asked)
    expect(turnOf('What does this do?')?.desk).toBeUndefined()

    agent.next.setMentions(agent.threads.deskNow()!.id, [threadReference(id), 'BP/entity.json'])
    host.editorSelection = () => null
    agent.next.captureSelection()
    expect(await agent.desk.send('Make it faster')).toBe(id)
    expect(turnOf('Make it faster')).toMatchObject({
      context: expect.stringContaining('BP/entity')
    })
  })
})

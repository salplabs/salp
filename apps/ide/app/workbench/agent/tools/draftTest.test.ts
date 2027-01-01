// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  call,
  closeAgents,
  paths,
  resetAgent,
  script,
  titled,
  writableSetup,
  write,
  writes
} from '../../../../test/agentSession'
import { flushPromises } from '../../../../test/owner'
import { streamAgentTurn } from '../client'

vi.mock('../client', () => import('../../../../test/agentClient'))

beforeEach(resetAgent)
afterEach(closeAgents)

describe('testing a draft', () => {
  it('keeps the tested draft up to date and goes back to the project after it', async () => {
    const { agent, id, bridge } = writableSetup({ 'a.json': 'old', 'b.json': 'old' })
    const { drafts } = bridge
    const turn = async (files: Record<string, string>) => {
      vi.mocked(streamAgentTurn).mockImplementationOnce(writes(files))
      await agent.turns.submit(id, 'Change it')
      await flushPromises()
    }
    await agent.test.start(id)
    expect(drafts.test).not.toHaveBeenCalled()
    await turn({ 'a.json': 'new' })
    expect(drafts.changed).not.toHaveBeenCalled()
    await agent.test.start(id)
    expect(drafts.test).toHaveBeenCalledWith(expect.objectContaining({ id }))
    // Another turn, and keeping one of two files, leave a draft to test.
    await turn({ 'a.json': 'newer', 'b.json': 'new' })
    expect(drafts.changed).toHaveBeenCalledTimes(1)
    await agent.review.accept(id, ['a.json'])
    expect(drafts.changed).toHaveBeenCalledTimes(2)
    expect(drafts.stop).not.toHaveBeenCalled()
    await agent.review.accept(id)
    expect(drafts.stop).toHaveBeenCalledExactlyOnceWith(id, true)

    // Keeping one file first doesn't make the rejected rest a kept draft.
    await turn({ 'a.json': 'bad', 'b.json': 'bad' })
    await agent.test.start(id)
    await agent.review.accept(id, ['a.json'])
    await agent.review.reject(id)
    expect(drafts.stop).toHaveBeenLastCalledWith(id, false)

    await turn({ 'a.json': 'worse' })
    drafts.test.mockRejectedValueOnce(new Error('No such profile'))
    await agent.test.start(id)
    expect(agent.threads.activeNow()!.messages.at(-1)).toMatchObject({
      role: 'error',
      text: 'No such profile'
    })
  })

  it('goes on testing in the job once a tested part is added to it', async () => {
    const { agent, bridge } = writableSetup({})
    script({
      'One part': emit =>
        call(emit, 'StartAgent', { title: 'Model', prompt: 'Shape it', job: 'Ghost' }),
      'Shape it': async emit => {
        await write('RP/ghost.geo.json', '"a"')(emit)
        await bridge.drafts.test({ id: titled(agent, 'Model').id })
      }
    })
    await agent.desk.send('One part')
    const job = titled(agent, 'Ghost').id
    await vi.waitFor(() => expect(paths(agent, job)).toHaveLength(1))
    await flushPromises()
    expect(bridge.drafts.move).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: job }))
    // Only the user starts a build that may open the server or the device page.
    expect(bridge.drafts.test).toHaveBeenCalledOnce()
    expect(bridge.drafts.stop).not.toHaveBeenCalled()
  })
})

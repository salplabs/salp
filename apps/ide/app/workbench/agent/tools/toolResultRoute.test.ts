import { beforeEach, expect, it, vi } from 'vite-plus/test'
const completed = vi.hoisted(() => vi.fn(() => true))
vi.mock('h3', () => ({
  defineHandler: (handler: unknown) => handler,
  readBody: async (event: { body: unknown }) => event.body
}))
vi.mock('../../../../server/utils/agentAccess', () => ({ requireAgentAccess: vi.fn() }))
vi.mock('../../../../server/utils/agentHost', () => ({ completeAgentTool: completed }))
import route from '../../../../server/api/agent/tool.post'
beforeEach(() => completed.mockClear())

it('sanitizes browser route metadata without losing readable output or valid typed facts', async () => {
  const data = {
    version: 1,
    checks: [{ kind: 'preview', state: 'unavailable' }],
    error: { code: 'PREVIEW_UNAVAILABLE' }
  }
  expect(
    await route({
      body: {
        requestId: 'request',
        ok: true,
        output: 'Written',
        data: { ...data, owner: '/private/root' }
      }
    } as never)
  ).toEqual({ ok: true })
  expect(completed).toHaveBeenLastCalledWith('request', { ok: true, output: 'Written', data })
  await route({
    body: { requestId: 'request', ok: true, output: 'Written', data: { version: 9 } }
  } as never)
  expect(completed).toHaveBeenLastCalledWith(
    'request',
    expect.objectContaining({
      ok: true,
      data: expect.objectContaining({
        error: expect.objectContaining({ code: 'UNSUPPORTED_RESULT_DATA' })
      })
    })
  )
})

it('uses the h3 response status for malformed tool replies without forwarding them', async () => {
  const event = { body: { ok: true, output: 'Missing request ID' }, res: { status: 200 } }
  expect(await route(event as never)).toEqual({ ok: false })
  expect(event.res.status).toBe(400)
  expect(completed).not.toHaveBeenCalled()
})

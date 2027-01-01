// @vitest-environment jsdom
import { expect, it, vi } from 'vite-plus/test'
import { attachSessionCommands } from './commands'
import type { SessionContext } from './types'

it('loads what shows the agent before it opens the agent', async () => {
  const summon = vi.fn()
  const load = vi.fn(async () => ({ agent: { desk: { summon } } }))
  load.mockRejectedValueOnce(new Error('offline'))
  const attach = vi.fn()
  const failed = vi.fn()
  attachSessionCommands({
    session: {
      shell: { dialogs: { openSettings: vi.fn() } },
      output: { setMaximized: vi.fn() },
      agent: { load: async () => ({ desk: { summon } }) }
    },
    host: { attach },
    agent: { load },
    safely: (operation: () => Promise<unknown>) => operation().catch(failed)
  } as unknown as SessionContext)
  const { summonAgent } = attach.mock.calls[0]![0]

  summonAgent()
  await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
  expect(summon).not.toHaveBeenCalled()
  summonAgent()
  await vi.waitFor(() => expect(summon).toHaveBeenCalledOnce())
})

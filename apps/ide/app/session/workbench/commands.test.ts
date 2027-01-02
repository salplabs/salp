// @vitest-environment jsdom
import { expect, it, vi } from 'vite-plus/test'
import { createActionRegistry } from '~/shell/actions/actions'
import { trackLifetimes } from '../../../test/lifetimes'
import { flush } from '@solidjs/signals'
import { createShellCommands } from './commands'

const lifetime = trackLifetimes()

it('loads what shows the agent before it opens the agent', async () => {
  const summon = vi.fn()
  const load = vi.fn(async () => ({ agent: { desk: { summon } } }))
  load.mockRejectedValueOnce(new Error('offline'))
  const failed = vi.fn()
  const registry = lifetime().run(createActionRegistry)
  const { runAction } = createShellCommands({
    session: {
      shell: {
        appActions: {
          registry,
          run: (id: string) => registry.run(id, { hasProject: true, dirtyCount: 0 })
        }
      },
      output: { setMaximized: vi.fn() },
      agent: { load: async () => ({ desk: { summon } }) }
    },
    agent: { load },
    safely: (operation: () => Promise<unknown>) => operation().catch(failed)
  } as unknown as Parameters<typeof createShellCommands>[0])

  flush()
  runAction('work.summonAgent')
  await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
  expect(summon).not.toHaveBeenCalled()
  flush()
  runAction('work.summonAgent')
  await vi.waitFor(() => expect(summon).toHaveBeenCalledOnce())
})

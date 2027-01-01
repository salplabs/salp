import { definePanel } from '~/shell/sidebar/ui/definePanel'
import { Show, createMemo, createEffect } from 'solid-js'
import { createLatePart, type LatePart } from '~/shared/latePart'
import { MissingModel } from '~/shell/sidebar/ui/lazyPanel'
import { agentSettled } from '../agentSettled'
import type { AgentThreads } from '../threads/agentThreads'

export const agentPanel = definePanel({
  id: 'agent',
  label: 'Agent',
  icon: 'i-lucide-bot',
  mobile: false,
  defaultRegion: 'right',
  load: () => import('./AgentPanel').then(m => m.AgentPanel),
  create({ agent, sidebar, toast, ownerRevision, visible }): LatePart<AgentThreads> {
    const part = createLatePart(async () => {
      const [controller, { createAgentThreads }] = await Promise.all([
        agent.load(),
        import('../threads/agentThreads')
      ])
      return () => {
        const threads = createAgentThreads({
          host: sidebar.host,
          toast,
          ownerRevision,
          agent: controller
        })
        threads.run(controller.providers.refresh)
        return threads
      }
    })
    createEffect(
      () => visible().includes('agent'),
      shown => {
        if (shown) part.show()
      }
    )
    return part
  },
  render: (View, model) => {
    // Wait for the first list, then keep it visible through later refreshes.
    const settled = createMemo<AgentThreads | null>(shown => {
      const threads = model()()
      return threads && (shown === threads || agentSettled(threads.agent)) ? threads : null
    })
    return (
      <Show when={settled()} fallback={<MissingModel part={model()} />}>
        {threads => <View threads={threads()} />}
      </Show>
    )
  }
})

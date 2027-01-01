import type { Worlds } from '../worlds'
import { definePanel } from '~/shell/sidebar/ui/definePanel'
import { Show, createEffect } from 'solid-js'
import { createLatePart, type LatePart } from '~/shared/latePart'
import { MissingModel } from '~/shell/sidebar/ui/lazyPanel'

export const worldsPanel = definePanel({
  id: 'worlds',
  label: 'World Explorer',
  icon: 'i-lucide-globe-2',
  mobile: false,
  load: () => import('./WorldsPanel').then(m => m.WorldsPanel),
  create({ sidebar, toast, ownerRevision, visible }): LatePart<Worlds> {
    const active = () => visible().includes('worlds')
    const part = createLatePart(async () => {
      const { createWorlds } = await import('../worlds')
      return () => createWorlds({ host: sidebar.worlds, toast, ownerRevision, active })
    })
    createEffect(active, shown => {
      if (shown) part.show()
    })
    return part
  },
  render: (View, model) => (
    <Show when={model()()} fallback={<MissingModel part={model()} />}>
      {worlds => <View worlds={worlds()} />}
    </Show>
  )
})

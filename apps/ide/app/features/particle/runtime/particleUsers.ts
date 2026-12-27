import { createEffect, createSignal, onCleanup, untrack } from '@solidjs/signals'
import type { ParticlePreviewContext } from '~/shared/preview/previewContext'
import { findParticleUsers, type ParticleUser } from '../../shared/effectFirings'

/** The entities whose definitions name this effect; null while the index looks. */
export function createParticleUsers(options: {
  context(): ParticlePreviewContext | null
  identifier(): string | null
}) {
  const users = createSignal<readonly ParticleUser[] | null>(null)
  let generation = 0
  createEffect(
    () => {
      const context = options.context()
      return [context, context?.revision?.(), options.identifier()] as const
    },
    ([context, , identifier]) => {
      const token = ++generation
      const entities = context?.entities
      if (!context || !entities || !identifier) {
        users[1]([])
        return
      }
      untrack(() => {
        void findParticleUsers({ ...context, ...entities }, identifier)
          .catch(() => [])
          .then(found => {
            if (token === generation) users[1](found)
          })
      })
    }
  )
  onCleanup(() => {
    generation++
  })
  return users[0]
}

import { createEffect, createMemo, createSignal, onCleanup, untrack } from '@solidjs/signals'
import { createQuietRevision } from './quietRevision'
import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'
import { findParticleUsers, type ParticleUser } from '~/features/shared/effectFirings'

/** The entities whose definitions name this effect; null while the index looks. */
export function createParticleUsers(options: {
  context(): ParticlePreviewContext | null
  identifier(): string | null
}) {
  const [users, setUsers] = createSignal<readonly ParticleUser[] | null>(null)
  const revision = createQuietRevision(options.context)
  // An effect runs again for every new effect, even with the same name.
  const identifier = createMemo(options.identifier)
  let generation = 0
  createEffect(
    () => [options.context(), revision(), identifier()] as const,
    ([context, , identifier]) => {
      const token = ++generation
      const entities = context?.entities
      if (!context || !entities || !identifier) {
        setUsers([])
        return
      }
      untrack(() => {
        void findParticleUsers({ ...context, ...entities }, identifier)
          .catch(() => [])
          .then(found => {
            if (token === generation) setUsers(found)
          })
      })
    }
  )
  onCleanup(() => {
    generation++
  })
  return users
}

import { createEffect, untrack, type Accessor } from '@solidjs/signals'

/**
 * Moves the running server when the profile pins another server build, then
 * builds into it: like any server start, it would otherwise come back with
 * packs built for the last profile. Other profile switches build nothing.
 */
export function useServerMove(options: {
  /** The server build the profile pins; null while no server runs for the project. */
  pin: Accessor<string | null>
  /** Start the server, saying whether it moves to another build; undefined when that failed. */
  start: () => Promise<{ moving: boolean } | undefined>
  build: () => Promise<void>
}) {
  createEffect(options.pin, (pin, previous) => {
    if (!pin || !previous || pin === previous) return
    untrack(() => {
      void options.start().then(status => (status?.moving ? options.build() : undefined))
    })
  })
}

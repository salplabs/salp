import { createRoot, createSignal } from '@solidjs/signals'
import { whenSettled as settled } from '~/runtime/settled'
import { expect, it } from 'vitest'
import { useInitialWorkspaceRestore } from '~/composables/useInitialWorkspaceRestore'
import { useNativeLibrary } from './library'
import type { LibraryDependencies } from '../serviceContracts'

it('publishes an actionable empty library when native restoration completes without a catalog update', async () => {
  let finish!: () => void
  let dispose!: () => void
  const { restore, model } = createRoot(stop => {
    dispose = stop
    const restore = useInitialWorkspaceRestore({
      restore: () =>
        new Promise<void>(resolve => {
          finish = resolve
        }),
      afterRestore: async () => {},
      onError: cause => {
        throw cause
      }
    })
    const page = {
      library: {
        get visible() {
          return !restore.pending()
        },
        icons: {},
        createRequest: null,
        workspace: {
          hub: createSignal({})[0],
          catalogProjects: createSignal([])[0],
          libraries: createSignal([])[0],
          project: createSignal(null)[0],
          scaffoldCatalog: createSignal(null)[0],
          catalogBusy: createSignal(true)[0],
          catalogLabel: createSignal('Loading saved projects…')[0],
          loading: createSignal(false)[0],
          error: createSignal(null)[0]
        }
      },
      files: { intake: {} },
      shell: {}
    } as unknown as LibraryDependencies
    return { restore, model: useNativeLibrary(page) }
  })
  try {
    const changes: boolean[] = []
    model.subscribe(() => changes.push(model.getSnapshot().visible))
    expect(model.getSnapshot().visible).toBe(false)
    await settled()
    finish()
    await restore.ready
    await settled()
    expect(model.getSnapshot().visible).toBe(true)
    expect(model.getSnapshot().catalogBusy).toBe(true)
    expect(changes).toContain(true)
  } finally {
    dispose()
  }
})

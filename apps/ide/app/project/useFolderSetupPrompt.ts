import type { ConfirmFolderSetup, FolderSetup } from '@salplabs/ide-runtime/browser/hub'
import { createSignal, onCleanup } from '@solidjs/signals'

type FolderSetupRequest = FolderSetup & { resolve(create: boolean): void }

/** Asks whether an opened folder of packs may become a project. */
export function useFolderSetupPrompt() {
  const [request, setRequest] = createSignal<FolderSetupRequest | null>(null)
  let current: FolderSetupRequest | null = null

  const ask: ConfirmFolderSetup = (setup, signal) =>
    new Promise(resolve => {
      // Opening another folder replaces the question about the one before it.
      current?.resolve(false)
      function cancel() {
        asked.resolve(false)
      }
      const asked: FolderSetupRequest = {
        ...setup,
        resolve(create) {
          if (current !== asked) return
          signal?.removeEventListener('abort', cancel)
          current = null
          setRequest(null)
          resolve(create)
        }
      }
      current = asked
      signal?.addEventListener('abort', cancel, { once: true })
      setRequest(asked)
    })
  onCleanup(() => current?.resolve(false))
  return { ask, request, requestNow: () => current }
}

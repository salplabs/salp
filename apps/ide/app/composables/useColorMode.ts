import { createEffect, createMemo, createSignal, onCleanup, runWithOwner } from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { browserStorage, readStored, writeStored } from '~/utils/persistentStorage'

type Preference = 'light' | 'dark' | 'system'
const key = 'vueuse-color-scheme'
function createColorMode() {
  const storage = browserStorage()
  const stored = readStored(storage, key)
  const [preference, setPreference] = createSignal<Preference>(
    stored === 'light' || stored === 'dark' ? stored : 'system'
  )
  const media =
    typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : undefined
  const [systemDark, setSystemDark] = createSignal(media?.matches ?? false)
  const change = (event: MediaQueryListEvent) => {
    setSystemDark(event.matches)
  }
  media?.addEventListener('change', change)
  onCleanup(() => media?.removeEventListener('change', change))
  const resolved = createMemo(() =>
    preference() === 'system' ? (systemDark() ? 'dark' : 'light') : preference()
  )
  // The active native theme owns document classes and color-scheme.
  createEffect(preference, selected => {
    writeStored(storage, key, selected === 'system' ? 'auto' : selected)
  })
  return {
    get preference() {
      return preference()
    },
    set preference(value: string) {
      runWithOwner(null, () =>
        setPreference(value === 'light' || value === 'dark' ? value : 'system')
      )
    },
    get value() {
      return resolved()
    }
  }
}
let colorMode: ReturnType<typeof createColorMode> | undefined
const scope = createLifetime(null)
export function useColorMode() {
  return (colorMode ??= scope.run(createColorMode)!)
}
if (import.meta.hot) import.meta.hot.dispose(() => scope.dispose())

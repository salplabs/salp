import { createEffect, createStore, deep, type Store, type StoreSetter } from '@solidjs/signals'
import {
  readNavigationPrefs,
  persistNavigationPrefs,
  type NavigationPrefs
} from './navigationInputModel'

export type NavigationPreferences = {
  state: Store<NavigationPrefs>
  update: StoreSetter<NavigationPrefs>
}
export function createNavigationPreferences(): NavigationPreferences {
  const [state, update] = createStore(readNavigationPrefs())
  createEffect(() => deep(state), persistNavigationPrefs, { defer: true })
  return { state, update }
}

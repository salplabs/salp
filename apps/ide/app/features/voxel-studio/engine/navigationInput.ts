import { createEffect, createStore, deep } from '@solidjs/signals'
import { readNavigationPrefs, persistNavigationPrefs } from './navigationInputModel'

export function createNavigationPreferences() {
  const [state, update] = createStore(readNavigationPrefs())
  createEffect(() => deep(state), persistNavigationPrefs, { defer: true })
  return { state, update }
}

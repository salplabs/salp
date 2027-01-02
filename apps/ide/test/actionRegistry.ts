import { createRoot, flush } from '@solidjs/signals'
import { createActionRegistry, type ActionRegistry, type AppAction } from '~/shell/actions/actions'

/** A registry whose sources count from the moment they are registered. */
export function createTestActionRegistry() {
  // As in the app, where a component owns it: a memo without an owner runs again for every reader.
  const registry = createRoot(() => createActionRegistry())
  const registerSource: ActionRegistry['registerSource'] = (id, source) => {
    const release = registry.registerSource(id, source)
    flush()
    return release
  }
  return {
    ...registry,
    registerSource,
    register: (action: AppAction) => registerSource(action.id, { actions: () => [action] })
  }
}

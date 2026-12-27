import { createActionRegistry, type IdeAction } from '~/utils/actions'

export function createTestActionRegistry() {
  const registry = createActionRegistry()
  return {
    ...registry,
    register: (action: IdeAction) => registry.registerSource(action.id, { actions: () => [action] })
  }
}

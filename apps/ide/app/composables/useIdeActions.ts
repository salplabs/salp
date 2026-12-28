import { onCleanup, onSettled, untrack } from '@solidjs/signals'
import {
  createActionRegistry,
  type ActionContext,
  type IdeAction,
  type IdeActionGroup,
  type PressedKeys
} from '~/utils/actions'

export function useIdeActions(options: {
  context: () => ActionContext
  currentContext?: () => ActionContext
  actions: () => IdeAction[]
  groups?: () => IdeActionGroup[]
}) {
  const registry = createActionRegistry()
  let release: (() => void) | undefined

  onSettled(() => {
    release = untrack(() =>
      registry.registerSource('ide-actions', {
        actions: options.actions,
        groups: options.groups
      })
    )
  })

  onCleanup(() => {
    release?.()
  })

  async function run(id: string, contextOverride?: Partial<ActionContext>) {
    return registry.run(id, {
      ...(options.currentContext?.() ?? options.context()),
      ...contextOverride
    })
  }

  async function handleKeydown(event: KeyboardEvent, contextOverride?: Partial<ActionContext>) {
    return registry.handleKeydown(event, {
      ...(options.currentContext?.() ?? options.context()),
      ...contextOverride
    })
  }

  function keybindTargets(pressed: PressedKeys, contextOverride?: Partial<ActionContext>) {
    return registry.keybindTargets(pressed, {
      ...(options.currentContext?.() ?? options.context()),
      ...contextOverride
    })
  }

  return {
    registry,
    run,
    handleKeydown,
    keybindTargets
  }
}

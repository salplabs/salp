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

  /** The state an action is asked about when it runs. Only the parts that it reads are looked up. */
  const contextFor = (override?: Partial<ActionContext>): ActionContext => {
    const context = options.currentContext?.() ?? options.context()
    return override ? Object.create(context, Object.getOwnPropertyDescriptors(override)) : context
  }

  return {
    registry,
    run: (id: string, override?: Partial<ActionContext>) => registry.run(id, contextFor(override)),
    handleKeydown: (event: KeyboardEvent, override?: Partial<ActionContext>) =>
      registry.handleKeydown(event, contextFor(override)),
    keybindTargets: (pressed: PressedKeys, override?: Partial<ActionContext>) =>
      registry.keybindTargets(pressed, contextFor(override))
  }
}

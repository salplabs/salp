import { spread } from '@solidjs/web'
import { children, createComponent, createEffect } from 'solid-js'
import { Button as UiButton } from '@ui-sdk/solid/button'
import { Toggle as UiToggle } from '@ui-sdk/solid/toggle'
import { connectButtons } from './primitives'

/**
 * Lets a ui-sdk agent find and press our buttons. They are plain elements, which such an agent
 * doesn't know, because a page has hundreds of them and people don't need more. Call it where the
 * agent is created, before anything renders.
 */
export function exposeButtonsToAgents() {
  connectButtons((element, button) => {
    const render = (attributes: object) => {
      spread(element, attributes, true)
      return element
    }
    const { pressed, onPressedChange } = button
    // Resolving the component binds it to the element that is already there.
    const bound = children(() =>
      pressed
        ? createComponent(UiToggle, {
            get pressed() {
              return pressed()
            },
            get disabled() {
              return button.disabled()
            },
            get focusableWhenDisabled() {
              return button.focusable()
            },
            onPressedChange(next, details) {
              // The element's own listener already answers people.
              if (details.source === 'agent') onPressedChange?.(next)
            },
            render
          })
        : createComponent(UiButton, {
            get disabled() {
              return button.disabled()
            },
            get focusableWhenDisabled() {
              return button.focusable()
            },
            render
          })
    )
    createEffect(bound, () => {})
  })
}

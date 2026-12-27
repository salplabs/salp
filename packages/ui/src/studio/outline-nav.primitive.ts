import { createRovingFocus, definePrimitive } from '@ui-sdk/core'

/**
 * One tab stop over a column of navigation buttons: arrows, Home and End move between the
 * enabled ones, and the current section holds the stop until focus has been in the group.
 */
export const outlineNav = definePrimitive({
  name: 'outline-nav',
  options: { current: 'value' },
  state: (options: { current?: string | null }) => ({
    focused: null as string | null,
    current: options.current ?? null
  }),
  sync: options => ({ current: options.current ?? null }),
  api: context => ({
    roving: createRovingFocus(context, {
      slot: 'item',
      key: 'focused',
      orientation: () => 'vertical',
      loop: () => true,
      focusable: item => !item.props.disabled,
      preferred: item => item.key === context.store.get().current
    })
  }),
  slots: slot => ({
    root: slot({}),
    item: slot<{ value: string; disabled?: boolean }>({
      props: { value: 'string', disabled: 'boolean' },
      attrs: (state, part) => ({ tabindex: part.api.roving.tabIndex(state, part) }),
      on: {
        keydown: (event, { el, api }) => {
          if (el && api.roving.keydown(event, el)) event.preventDefault()
        }
      },
      bind: (el, part) => part.api.roving.bind(el, part)
    })
  })
})

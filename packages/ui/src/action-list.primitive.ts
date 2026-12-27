import { createRovingFocus, definePrimitive } from '@ui-sdk/core'

type ActionListOptions = {
  /** An item was pressed: clicked, or Enter or Space on it. */
  onActivate?: (key: string, event?: Event) => void
  /** ArrowRight on an item that opens more actions. */
  onOpen?: (key: string, event: Event) => void
  /** ArrowLeft or Escape inside a nested level. */
  onBack?: (event: Event) => void
  nested?: boolean
  disabled?: boolean
}

type HighlightState = { focused: string | null; hovered: string | null; within: boolean }

/**
 * An inline menu: one tab stop, with arrows, Home and End between enabled rows and the keys that
 * move into and out of a nested level. Hovering highlights a row without taking focus.
 */
export const actionList = definePrimitive({
  name: 'action-list',
  options: {
    onActivate: 'callback',
    onOpen: 'callback',
    onBack: 'callback',
    nested: 'boolean',
    disabled: 'boolean'
  },
  state: (options: ActionListOptions) => ({
    focused: null as string | null,
    hovered: null as string | null,
    within: false,
    disabled: options.disabled ?? false
  }),
  sync: options => ({ disabled: options.disabled ?? false }),
  api: context => {
    const roving = createRovingFocus(context, {
      slot: 'item',
      key: 'focused',
      orientation: () => 'vertical',
      loop: () => true,
      focusable: item => !context.store.get().disabled && !item.props.disabled
    })
    return {
      roving,
      highlighted: (state: HighlightState, key: string) =>
        (state.hovered ?? (state.within ? state.focused : null)) === key,
      hover: (key: string | null) => context.store.set({ hovered: key }),
      focusWithin: (within: boolean) => context.store.set({ within }),
      activate: (key: string, event?: Event) => {
        if (!context.store.get().disabled) context.options().onActivate?.(key, event)
      },
      keydown(event: KeyboardEvent, el: HTMLElement, key: string, opens: boolean) {
        const options = context.options()
        if (event.altKey || event.ctrlKey || event.metaKey) return
        if (event.key === 'ArrowRight' && opens) options.onOpen?.(key, event)
        else if ((event.key === 'ArrowLeft' || event.key === 'Escape') && options.nested)
          options.onBack?.(event)
        else {
          if (roving.keydown(event, el)) context.store.set({ hovered: null })
          return
        }
        event.preventDefault()
        event.stopPropagation()
      }
    }
  },
  slots: slot => ({
    root: slot({
      role: 'menu',
      keys: { none: 'Its items take focus and handle the keys' },
      attrs: state => ({ 'aria-disabled': state.disabled ? 'true' : undefined }),
      on: {
        focusin: (_event, { api }) => api.focusWithin(true),
        focusout: (event, { el, api }) => {
          if (!(event.relatedTarget instanceof Node) || !el?.contains(event.relatedTarget))
            api.focusWithin(false)
        },
        pointerleave: (_event, { api }) => api.hover(null)
      }
    }),
    item: slot<{ value: string; checked?: boolean; opens?: boolean; disabled?: boolean }>({
      role: (_state, { props }) => (props.checked === undefined ? 'menuitem' : 'menuitemcheckbox'),
      roles: ['menuitem', 'menuitemcheckbox'],
      props: { value: 'string', checked: 'value', opens: 'boolean', disabled: 'boolean' },
      focus: 'roving',
      keys: ['ArrowUp', 'ArrowDown', 'Home', 'End', 'ArrowRight', 'ArrowLeft', 'Escape'],
      attrs: (state, part) => ({
        tabindex: part.api.roving.tabIndex(state, part),
        'aria-checked': part.props.checked === undefined ? undefined : String(part.props.checked),
        'aria-haspopup': part.props.opens ? 'menu' : undefined,
        'aria-disabled': state.disabled || part.props.disabled ? 'true' : undefined,
        'data-highlighted': part.api.highlighted(state, part.key) ? '' : undefined,
        'data-disabled': state.disabled || part.props.disabled ? '' : undefined
      }),
      press: ({ api, key, props }, event) => {
        if (!props.disabled) api.activate(key, event)
      },
      on: {
        keydown: (event, { el, api, key, props }) => {
          if (el) api.keydown(event, el, key, !!props.opens)
        },
        pointerenter: (_event, { api, key, props }) => api.hover(props.disabled ? null : key),
        pointerleave: (_event, { api }) => api.hover(null)
      },
      bind: (el, part) => part.api.roving.bind(el, part)
    })
  })
})

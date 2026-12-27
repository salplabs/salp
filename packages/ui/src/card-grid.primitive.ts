import { createRovingFocus, definePrimitive } from '@ui-sdk/core'

type CardGridOptions = {
  /** Every card's key in order, mounted or not. */
  keys?: readonly string[]
  /** Cards per row; 1 for a list. */
  columns?: number
  /** Rows Page Up and Page Down move. */
  pageRows?: number
  /** A key press moves to a card that may not be mounted yet: show it. */
  onReveal?: (index: number) => void
  /** A card was pressed: clicked, or Enter or Space on it. */
  onActivate?: (key: string, event?: Event) => void
}

/**
 * One tab stop over a grid or list of cards that may be virtualized: arrows
 * move by card and by row, Home/End to the row's ends (with Control or
 * Command, the first and last card), Page Up/Down by `pageRows`. A move to
 * an unmounted card reveals it; focus follows once it binds.
 */
export const cardGrid = definePrimitive({
  name: 'card-grid',
  options: {
    keys: 'value',
    columns: 'number',
    pageRows: 'number',
    onReveal: 'callback',
    onActivate: 'callback'
  },
  state: (_options: CardGridOptions) => ({ focused: null as string | null }),
  api: context => {
    const roving = createRovingFocus(context, {
      slot: 'card',
      key: 'focused',
      orientation: () => 'both',
      move(event, { from, rtl }) {
        if (event.altKey || event.shiftKey) return
        const { keys = [], columns: given = 1, pageRows = 4 } = context.options()
        const columns = Math.max(1, given)
        const index = keys.indexOf(from.key)
        if (index < 0) return
        const rowStart = index - (index % columns)
        const corner = event.ctrlKey || event.metaKey
        const step = rtl ? -1 : 1
        const targets: Record<string, number> = {
          ArrowRight: index + step,
          ArrowLeft: index - step,
          ArrowDown: index + columns,
          ArrowUp: index - columns,
          Home: corner ? 0 : rowStart,
          End: corner ? keys.length - 1 : rowStart + columns - 1,
          PageDown: index + pageRows * columns,
          PageUp: index - pageRows * columns
        }
        const target = targets[event.key]
        if (target === undefined) return
        if ((corner && event.key !== 'Home' && event.key !== 'End') || !keys.length) return
        const next = Math.max(0, Math.min(keys.length - 1, target))
        if (next !== index) context.options().onReveal?.(next)
        return keys[next]
      }
    })
    return {
      roving,
      activate: (key: string, event?: Event) => context.options().onActivate?.(key, event)
    }
  },
  slots: slot => ({
    root: slot({
      role: 'listbox',
      keys: { none: 'Its cards take focus and handle the keys' }
    }),
    card: slot<{ value: string; index: number; count: number; disabled?: boolean }>({
      role: 'option',
      props: { value: 'string', index: 'number', count: 'number', disabled: 'boolean' },
      focus: 'roving',
      keys: [
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
        'Home',
        'End',
        'PageUp',
        'PageDown'
      ],
      attrs: (state, part) => {
        const stop = part.api.roving.tabIndex(state, part)
        return {
          tabindex: stop,
          // The focus stop is the card the person is on.
          'aria-selected': stop === '0' ? 'true' : 'false',
          'aria-posinset': String(part.props.index + 1),
          'aria-setsize': String(part.props.count),
          'aria-disabled': part.props.disabled ? 'true' : undefined,
          'data-index': String(part.props.index)
        }
      },
      press: ({ api, key, props }, event) => {
        if (!props.disabled) api.activate(key, event)
      },
      on: {
        keydown: (event, { el, api }) => {
          if (el && api.roving.keydown(event, el)) event.preventDefault()
        }
      },
      bind: (el, part) => part.api.roving.bind(el, part)
    })
  })
})

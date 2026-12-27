import {
  createChange,
  createReorder,
  createRovingFocus,
  definePrimitive,
  reorderMessage,
  type ChangeDetails,
  type ReorderDraft,
  type ReorderOrientation,
  type ReorderReason
} from '@ui-sdk/core'

type SortableOptions = {
  value?: string[]
  defaultValue?: string[]
  onValueChange?: (value: string[], details: ChangeDetails<ReorderReason>) => void
  /**
   * Runs just before `onValueChange` with the item that was dropped somewhere new.
   * Passing it means the host applies the move itself, so a drop whose value change
   * it cancels is still announced as a drop, not as a put-back. Returning `false`
   * means the host refused the move, so it is announced as a put-back.
   */
  onItemMove?: (move: { key: string; from: number; to: number }) => boolean | void
  selected?: string | null
  defaultSelected?: string | null
  onSelectedChange?: (
    selected: string | null,
    details: ChangeDetails<'item-press' | 'list-navigation'>
  ) => void
  orientation?: ReorderOrientation
  /** Items can still be selected, but not picked up. */
  locked?: boolean
  /** The name screen readers hear for an item while it moves, when its content isn't plain text. */
  itemLabel?: (key: string) => string | undefined
}

/**
 * A single-select listbox whose options reorder by drag, or with Space and the arrows.
 * Selection follows focus, and dropping an item reports the whole new order.
 */
export const sortable = definePrimitive({
  name: 'sortable',
  options: {
    value: 'list',
    defaultValue: 'list',
    onValueChange: 'callback',
    onItemMove: 'callback',
    selected: 'value',
    defaultSelected: 'value',
    onSelectedChange: 'callback',
    orientation: 'string',
    locked: 'boolean',
    itemLabel: 'callback'
  },
  controlled: ['value', 'selected'],
  state: (options: SortableOptions) => ({
    value: options.value ?? options.defaultValue ?? [],
    moving: null as ReorderDraft | null,
    selected: options.selected ?? options.defaultSelected ?? null,
    focused: null as string | null,
    orientation: options.orientation ?? 'vertical',
    locked: options.locked ?? false
  }),
  sync: options => ({
    ...(options.value === undefined ? {} : { value: options.value }),
    ...(options.selected === undefined ? {} : { selected: options.selected }),
    orientation: options.orientation ?? 'vertical',
    locked: options.locked ?? false
  }),
  api: context => {
    const change = createChange(context)
    const orientation = () => context.store.get().orientation
    const roving = createRovingFocus(context, {
      slot: 'item',
      key: 'focused',
      remember: false,
      preferred: item => item.key === context.store.get().selected,
      claims: (state, item) =>
        state.selected ? item.key === state.selected : item.key === state.value[0],
      orientation: () => {
        const current = orientation()
        return current === 'grid' ? 'both' : current
      },
      loop: () => false
    })
    // A move the host took over: announced at its new place even though the change was cancelled.
    let applied: { key: string; position: number; total: number } | null = null
    const reorder = createReorder(context, {
      slot: 'item',
      key: 'value',
      draft: 'moving',
      set: (value, details) => {
        const { moving, value: before } = context.store.get()
        const onItemMove = context.options().onItemMove
        if (moving && onItemMove) {
          const to = value.indexOf(moving.key)
          const taken = onItemMove({ key: moving.key, from: before.indexOf(moving.key), to })
          applied =
            taken === false ? null : { key: moving.key, position: to + 1, total: value.length }
        }
        return change('value', value, details)
      },
      message: message => {
        const moved = applied
        applied = null
        return message.type === 'cancel' && moved?.key === message.key
          ? reorderMessage({ ...message, type: 'drop', ...moved })
          : reorderMessage(message)
      },
      orientation,
      disabled: () => context.store.get().locked,
      label: key => context.options().itemLabel?.(key)
    })
    const select = (key: string, reason: 'item-press' | 'list-navigation', event?: Event) => {
      if (context.store.get().selected !== key) change('selected', key, { reason, event })
    }
    return {
      roving,
      reorder,
      select: (key: string, event?: Event) => select(key, 'item-press', event),
      keydown(event: KeyboardEvent, el: HTMLElement, key: string) {
        if (reorder.keydown(event, key)) return
        const moved = roving.keydown(event, el)
        if (moved) select(moved.key, 'list-navigation', event)
      }
    }
  },
  slots: slot => ({
    root: slot({
      role: 'listbox',
      keys: { none: 'Its options take focus and handle the keys' },
      state: (state, { api }) => ({ order: api.reorder.order(state) }),
      attrs: state => ({
        'aria-roledescription': 'sortable list',
        'aria-orientation': state.orientation === 'horizontal' ? 'horizontal' : undefined,
        'data-orientation': state.orientation
      })
    }),
    item: slot<{ value: string }>({
      role: 'option',
      props: { value: 'string' },
      focus: 'roving',
      keys: [
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
        'Home',
        'End',
        ' ',
        'Enter',
        'Escape'
      ],
      attrs: (state, part) => ({
        'aria-roledescription': 'sortable item',
        'aria-selected': String(part.key === state.selected),
        tabindex: part.api.roving.tabIndex(state, part),
        'data-selected': part.key === state.selected ? '' : undefined,
        'data-grabbed': state.moving?.key === part.key ? '' : undefined,
        'data-dragging': part.api.reorder.dragging(state, part.key) ? '' : undefined
      }),
      press: ({ api, key }, event) => api.select(key, event),
      on: {
        keydown: (event, { el, api, key }) => {
          if (el) api.keydown(event, el, key)
        },
        pointerdown: (event, { api, key }) => api.reorder.pointerdown(event, key)
      },
      bind: (el, part) => {
        const cleanups = [part.api.roving.bind(el, part), part.api.reorder.bind(el, part)]
        return () => cleanups.forEach(cleanup => cleanup())
      }
    })
  }),
  agent: { actions: ['select'] }
})

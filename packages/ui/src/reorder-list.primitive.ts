import {
  createChange,
  createReorder,
  definePrimitive,
  type ChangeDetails,
  type ReorderDraft,
  type ReorderReason
} from '@ui-sdk/core'

type ReorderListOptions = {
  value?: string[]
  onValueChange?: (value: string[], details: ChangeDetails<ReorderReason>) => void
  /** Runs just before `onValueChange` with the item that was dropped somewhere new. */
  onItemMove?: (move: { key: string; from: number; to: number }) => void
  disabled?: boolean
  itemLabel?: (key: string) => string | undefined
}

/**
 * A list whose items hold their own controls, like text fields, so each moves by a handle: drag
 * it, or press Space on it, move with the arrows and press Space again.
 */
export const reorderList = definePrimitive({
  name: 'reorder-list',
  options: {
    value: 'list',
    onValueChange: 'callback',
    onItemMove: 'callback',
    disabled: 'boolean',
    itemLabel: 'callback'
  },
  controlled: ['value'],
  state: (options: ReorderListOptions) => ({
    value: options.value ?? [],
    moving: null as ReorderDraft | null,
    disabled: options.disabled ?? false
  }),
  sync: options => ({
    ...(options.value === undefined ? {} : { value: options.value }),
    disabled: options.disabled ?? false
  }),
  api: context => {
    const change = createChange(context)
    const reorder = createReorder(context, {
      slot: 'item',
      key: 'value',
      draft: 'moving',
      set: (value, details) => {
        const { moving, value: before } = context.store.get()
        if (moving)
          context.options().onItemMove?.({
            key: moving.key,
            from: before.indexOf(moving.key),
            to: value.indexOf(moving.key)
          })
        return change('value', value, details)
      },
      disabled: () => context.store.get().disabled,
      label: key => context.options().itemLabel?.(key)
    })
    return { reorder }
  },
  slots: slot => ({
    root: slot({
      role: 'list',
      state: (state, { api }) => ({ order: api.reorder.order(state) })
    }),
    item: slot<{ value: string }>({
      role: 'listitem',
      props: { value: 'string' },
      attrs: (state, part) => ({
        'data-grabbed': state.moving?.key === part.key ? '' : undefined,
        'data-dragging': part.api.reorder.dragging(state, part.key) ? '' : undefined
      }),
      bind: (el, part) => part.api.reorder.bind(el, part)
    }),
    handle: slot<{ value: string }>({
      props: { value: 'string' },
      attrs: (state, part) => ({
        type: 'button',
        'aria-disabled': state.disabled ? 'true' : undefined,
        'aria-pressed': state.moving?.key === part.key ? 'true' : 'false'
      }),
      on: {
        keydown: (event, { api, key }) => {
          api.reorder.keydown(event, key)
        },
        pointerdown: (event, { api, key }) => api.reorder.pointerdown(event, key)
      }
    })
  })
})

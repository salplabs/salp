import { createChange, definePrimitive, type ChangeDetails } from '@ui-sdk/core'

export type TreeAgentItem = {
  value: string
  label: string
  disabled?: boolean
  expanded?: boolean
  /** Missing for a row that can't expand. */
  children?: TreeAgentItem[]
}

type TreeOptions = {
  multiple: boolean
  /** Rows that this list doesn't know don't count. */
  value: readonly string[]
  onValueChange: (
    value: string | readonly string[] | null,
    details: ChangeDetails<'imperative'>
  ) => void
  onToggle: (key: string, expanded: boolean) => void
  /** Read only when an agent asks for the rows. */
  rows: () => TreeAgentItem[]
}

/**
 * A windowed tree as agents see it. Its rows are plain elements that ui-sdk doesn't know, so their
 * number costs nothing. The tree handles their focus and keys itself.
 */
export const virtualTree = definePrimitive({
  name: 'tree',
  options: {
    multiple: 'boolean',
    value: 'list',
    onValueChange: 'callback',
    onToggle: 'callback',
    rows: 'callback'
  },
  controlled: ['value'],
  // Only agents read it, so a new selection doesn't build the tree's attributes again.
  live: ['value'],
  state: (options: TreeOptions) => ({ multiple: options.multiple, value: options.value }),
  sync: options => ({ multiple: options.multiple, value: options.value }),
  api: context => {
    const change = createChange(context)
    return {
      getValue: () => context.store.get().value,
      setValue: (value: string | readonly string[] | null) =>
        change('value', value as readonly string[], { reason: 'imperative' }),
      expand: (value: string) => context.options().onToggle(value, true),
      collapse: (value: string) => context.options().onToggle(value, false),
      rows: () => context.options().rows()
    }
  },
  agent: {
    actions: ['expand', 'collapse', 'setValue'],
    closed: true,
    items: api => api.rows()
  },
  slots: slot => ({
    root: slot({
      role: 'tree',
      keys: { none: 'Focus stays on a row. The tree handles its keys.' },
      attrs: state => ({ 'aria-multiselectable': state.multiple ? 'true' : undefined })
    })
  })
})
